/* eslint-disable @typescript-eslint/naming-convention -- DynamoDB・SNS の API と、テーブルの属性名に合わせる */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { generateOverview, Material, OverviewResult } from './overview';

// github/notifier/index.ts の Post と合わせること
interface GitHubPost {
  posted_at: number;
  title: string;
  url: string;
}

// hatebu/notifier/index.ts の Post と合わせること
interface HatebuPost {
  posted_at: number;
  author: string;
  comment: string;
  title: string;
  url: string;
}

// source は、Subscriber が取得した README や記事の本文。取得できなかったエントリーにはない
type WithSource<T> = T & { source?: string; };

// 手動実行のときだけ date（YYYY-MM-DD）で対象日を指定する。EventBridge Scheduler からは指定せず、前日を対象にする
interface DigestEvent {
  date?: string;
}

interface Period {
  // YYYY-MM-DD（JST）
  date: string;
  // epoch 秒。end は含まない
  start: number;
  end: number;
}

const GITHUB_STATE_TABLE_NAME = process.env.GITHUB_STATE_TABLE_NAME!;
const HATEBU_STATE_TABLE_NAME = process.env.HATEBU_STATE_TABLE_NAME!;
const DIGEST_TOPIC_ARN = process.env.DIGEST_TOPIC_ARN!;

const TIME_ZONE = 'Asia/Tokyo';

// Subscriber と Notifier の ttl（30日）と合わせること
const RETENTION_SECONDS = 30 * 24 * 60 * 60;

// Bedrock（digest/overview.ts の90秒）と合わせて115秒にし、Lambda の Timeout（150秒）に収める。
// 収めるのは、Lambda 全体がタイムアウトすると、一覧だけで送るフォールバックも働かないため
const SCAN_TIMEOUT_MS = 15_000;
const SNS_TIMEOUT_MS = 10_000;

const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const snsClient = new SNSClient({});

export const handler = async (event: DigestEvent | undefined): Promise<void> => {
  const period = periodOf(event?.date, new Date());
  console.info('Starting digest for', period);

  const [githubPosts, hatebuPosts] = await Promise.all([
    scanPosts<GitHubPost>(GITHUB_STATE_TABLE_NAME, period),
    scanPosts<HatebuPost>(HATEBU_STATE_TABLE_NAME, period),
  ]);

  // 0件でも送るのは、ダイジェストが動いて届いていることを、メールが来ることで確かめるため
  const overview = githubPosts.length === 0 && hatebuPosts.length === 0 ? undefined : await overviewOf([
    ...githubPosts.map((post): Material => ({ service: 'GitHub', title: post.title, url: post.url, source: post.source })),
    ...hatebuPosts.map((post): Material => ({
      service: 'はてなブックマーク', title: post.title, url: post.url, comment: post.comment, source: post.source,
    })),
  ]);

  await snsClient.send(new PublishCommand({
    TopicArn: DIGEST_TOPIC_ARN,
    // 件名に日本語を使わないのは、SNS が ASCII の文字しか受け付けないため
    Subject: `masutaka-feed digest ${period.date}`,
    Message: buildMessage(period, githubPosts, hatebuPosts, overview),
  }), { abortSignal: AbortSignal.timeout(SNS_TIMEOUT_MS) });
  console.info(`Published digest: ${githubPosts.length} GitHub posts, ${hatebuPosts.length} Hatebu posts`);
};

const epochSecondsOf = (date: Temporal.PlainDate): number =>
  date.toZonedDateTime(TIME_ZONE).epochMilliseconds / 1000;

const periodOfDate = (date: Temporal.PlainDate): Period => ({
  date: date.toString(),
  start: epochSecondsOf(date),
  end: epochSecondsOf(date.add({ days: 1 })),
});

// Temporal.Now を使わないのは、テストの mock.timers が Date しか差し替えられないため
const periodOf = (date: string | undefined, now: Date): Period => {
  const today = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(TIME_ZONE).toPlainDate();
  if (date === undefined) {
    return periodOfDate(today.subtract({ days: 1 }));
  }

  const period = periodOfDate(parseDate(date));
  // 今日と未来を断るのは、途中までの分や0件を、その日のダイジェストとして送らないため
  if (period.start >= epochSecondsOf(today)) {
    throw new Error(`Invalid date (not before today): ${date}`);
  }
  // TTL より前を断るのは、消えた分が欠けたダイジェストを、その日のものとして送らないため
  if (period.start < now.getTime() / 1000 - RETENTION_SECONDS) {
    throw new Error(`Invalid date (older than the TTL): ${date}`);
  }
  return period;
};

// 形式を正規表現でも確かめるのは、Temporal が 20261120 や時刻付きの文字列も受け付けるため
const parseDate = (date: string): Temporal.PlainDate => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    try {
      return Temporal.PlainDate.from(date);
    } catch {
      // 2026-02-30 のような実在しない日付は RangeError になる
    }
  }
  throw new Error(`Invalid date: ${date}`);
};

// 件数が少ないため、インデックスを作らずに Scan で絞り込む
const scanPosts = async <T extends { posted_at: number; }>(
  tableName: string,
  period: Period,
): Promise<WithSource<T>[]> => {
  const posts: WithSource<T>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  // ページ送りの全体にかける
  const abortSignal = AbortSignal.timeout(SCAN_TIMEOUT_MS);

  do {
    const response = await dynamoClient.send(new ScanCommand({
      TableName: tableName,
      ProjectionExpression: 'post, #source',
      FilterExpression: 'post.posted_at >= :start AND post.posted_at < :end',
      // source は DynamoDB の予約語のため
      ExpressionAttributeNames: { '#source': 'source' },
      ExpressionAttributeValues: { ':start': period.start, ':end': period.end },
      ExclusiveStartKey: exclusiveStartKey,
    }), { abortSignal });
    posts.push(...(response.Items ?? []).map((item) => ({
      ...item.post as T,
      source: item.source as string | undefined,
    })));
    exclusiveStartKey = response.LastEvaluatedKey;
  } while (exclusiveStartKey);

  return posts.sort((a, b) => a.posted_at - b.posted_at);
};

// 総括を作れなくても、一覧だけで送る
const overviewOf = async (materials: Material[]): Promise<string | undefined> => {
  let result: OverviewResult;
  try {
    result = await generateOverview(materials);
  } catch (error) {
    // 応答の形が想定と違うなど、generateOverview で拾えなかった例外でも一覧だけで送る
    console.warn('Publishing without overview (unexpected-error):', error);
    return undefined;
  }
  if (!result.ok) {
    console.warn(`Publishing without overview (${result.reason}):`, result.detail);
    return undefined;
  }
  return result.overview;
};

const buildMessage = (
  period: Period,
  githubPosts: GitHubPost[],
  hatebuPosts: HatebuPost[],
  overview: string | undefined,
): string => {
  const githubLines = githubPosts.map((post) => `- ${post.title}\n  ${post.url}`);
  const hatebuLines = hatebuPosts.map((post) =>
    `- ${`id:${post.author} ${post.comment} > ${post.title}`.replace(/ +/g, ' ')}\n  ${post.url}`);

  return [
    `${period.date} のダイジェスト（GitHub ${githubPosts.length}件、はてなブックマーク ${hatebuPosts.length}件）`,
    ...(overview !== undefined ? [`✨ AI による総括\n${overview}`] : []),
    ...(githubLines.length > 0 ? [`■ GitHub\n${githubLines.join('\n')}`] : []),
    ...(hatebuLines.length > 0 ? [`■ はてなブックマーク\n${hatebuLines.join('\n')}`] : []),
  ].join('\n\n') + '\n';
};
