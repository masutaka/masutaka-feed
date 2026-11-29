import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createRestAPIClient } from 'masto';
import { Context, SQSEvent } from 'aws-lambda';
import { sendPushoverMessage } from './pushover';
import { IntroductionResult, generateIntroduction, isIntroductionTarget, parseRepositoryUrl } from './introduction';

// github/subscriber/index.ts の QueueMessage と合わせること
interface QueueMessage {
  entryId: string;
  entryTitle: string;
  entryUrl: string;
}

const ITEM_TITLE_IGNORE_REGEXP = new RegExp(process.env.ITEM_TITLE_IGNORE_REGEXP!);
const ITEM_URL_IGNORE_REGEXP = new RegExp(process.env.ITEM_URL_IGNORE_REGEXP!);
const ITEM_TITLE_PUSHOVER_REGEXP = new RegExp(process.env.ITEM_TITLE_PUSHOVER_REGEXP!);
const MASTODON_URL = process.env.MASTODON_URL!;
const MASTODON_ACCESS_TOKEN = process.env.MASTODON_ACCESS_TOKEN!;
const PUSHOVER_USER_KEY = process.env.PUSHOVER_USER_KEY!;
const PUSHOVER_APP_TOKEN = process.env.PUSHOVER_APP_TOKEN!;
const STATE_TABLE_NAME = process.env.STATE_TABLE_NAME!;

// README（5秒）・Bedrock（15秒）・Mastodon（35秒）・DynamoDB（3秒）・Pushover（10秒）の合計68秒を、Lambda の Timeout（75秒）に収める。
// Mastodon には残りの時間を回す。投稿は済んだのに応答が遅れてタイムアウトすると、SQS の再試行で二重に投稿されるため
const MASTODON_TIMEOUT_MS = 35_000;
const DYNAMODB_TIMEOUT_MS = 3_000;

// github/subscriber/index.ts の ttl と合わせること
const POST_TTL_SECONDS = 30 * 24 * 60 * 60;

// Mastodon は本文の URL を長さによらず23文字と数える（インスタンスの configuration.statuses.characters_reserved_per_url）
// https://docs.joinmastodon.org/entities/Instance/#characters_reserved_per_url
// https://github.com/mastodon/mastodon/blob/v4.7.5/app/validators/status_length_validator.rb#L4-L5
const MASTODON_MAX_LENGTH = 500;
const MASTODON_URL_LENGTH = 23;

const mastodonClient = createRestAPIClient({
  url: MASTODON_URL,
  accessToken: MASTODON_ACCESS_TOKEN,
  timeout: MASTODON_TIMEOUT_MS,
});

const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// ダイジェストに載せる投稿の内容。source は紹介文の材料にした README。digest/index.ts の GitHubPost と合わせること
interface Post {
  title: string;
  url: string;
  source?: string;
}

// BatchSize を 1 にしているので、Records は 1 件だけ届く。
// 上げると、バッチ内の一部が失敗したときに成功した分も再投稿される。
export const handler = async (
  event: SQSEvent,
  _context: Context
): Promise<void> => {
  for (const record of event.Records) {
    const message: QueueMessage = JSON.parse(record.body);
    await notify(message);
  }
};

const notify = async (message: QueueMessage): Promise<void> => {
  console.info('Starting GitHub notifier with message:', message);

  const { entryId, entryTitle, entryUrl } = message;

  // ワークアラウンド: 相対パスの場合は完全なURLに変換
  const processedUrl = entryUrl.startsWith('/')
    ? `https://github.com${entryUrl}`
    : entryUrl;

  if (processedUrl !== entryUrl) {
    console.warn(`[Workaround] Converted relative path to full URL: ${processedUrl}`);
  }

  return await processEntry(entryId, entryTitle, processedUrl);
};

const processEntry = async (entryId: string, title: string, url: string): Promise<void> => {
  console.info(`Processing entry for GitHub: ${url}`);

  if (isIgnoredEntry(entryId)) {
    console.info(`Ignoring entry: ${entryId}`);
    return;
  }

  if (ITEM_TITLE_IGNORE_REGEXP.test(title)) {
    console.info(`Ignoring entry "${title}" (matched ${ITEM_TITLE_IGNORE_REGEXP})`);
    return;
  }

  if (ITEM_URL_IGNORE_REGEXP.test(url)) {
    console.info(`Ignoring entry "${url}" (matched ${ITEM_URL_IGNORE_REGEXP})`);
    return;
  }

  const message = buildMessage(title, url);
  const { status, readme } = await buildMastodonStatus(entryId, title, url, message);

  const mastodonResponse = await postToMastodon(status);
  console.info('Successfully posted to Mastodon:', mastodonResponse);

  await recordPost(entryId, { title, url: message, ...(readme !== undefined && { source: readme }) });

  // Pushover は best effort（失敗してもエントリーは処理済みとする）
  try {
    const pushoverResponse = await sendPushover(title, message);
    console.info('Successfully sent to Pushover:', pushoverResponse);
  } catch (error) {
    console.warn('Pushover failed (best effort); ignoring:', error);
  }
};

// GH_TITLE_IGNORE_REGEXP（タイトル）とは別に <id> でも除外するのは、表示用の文言が変わっても除外できるようにするため。
// subscriber で除外しないのは、フィードのエントリーをすべて DynamoDB に残すため
const isIgnoredEntry = (entryId: string): boolean =>
  /^tag:github\.com,2008:(?:pr_merged|publish_release)\//.test(entryId);

const postToMastodon = async (status: string): Promise<any> => {
  try {
    return await mastodonClient.v1.statuses.create({
      status,
    });
  } catch (error) {
    console.error('Failed to post to Mastodon:', error);
    throw error;
  }
};

// 投げ直さないのは、投稿は済んでいて、SQS の再試行で二重に投稿されるため。記録できなければダイジェストに載らないだけで済む
/* eslint-disable @typescript-eslint/naming-convention -- DynamoDB の API と、テーブルの属性名に合わせる */
const recordPost = async (entryId: string, post: Post): Promise<void> => {
  const now = Math.floor(Date.now() / 1000);
  try {
    await dynamoClient.send(new UpdateCommand({
      TableName: STATE_TABLE_NAME,
      Key: { entry_id: entryId },
      // ttl を if_not_exists で書くのは、Subscriber より先に書いたときも、項目が消えずに残り続けないようにするため
      UpdateExpression: 'SET post = :post, #ttl = if_not_exists(#ttl, :ttl)',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':post': { posted_at: now, ...post },
        ':ttl': now + POST_TTL_SECONDS,
      },
    }), { abortSignal: AbortSignal.timeout(DYNAMODB_TIMEOUT_MS) });
  } catch (error) {
    console.warn('Failed to record post (ignored):', error);
  }
};
/* eslint-enable @typescript-eslint/naming-convention */

const sendPushover = async (title: string, message: string): Promise<any> => {
  if (!ITEM_TITLE_PUSHOVER_REGEXP.test(title)) {
    console.info(`Skipping Pushover notification for "${title}" (no match with ${ITEM_TITLE_PUSHOVER_REGEXP})`);
    return Promise.resolve('Skipped Pushover notification');
  }

  try {
    return await sendPushoverMessage({
      user: PUSHOVER_USER_KEY,
      token: PUSHOVER_APP_TOKEN,
    }, {
      title,
      message, // required
      device: 'Android',
      priority: 0,      // normal
      sound: 'gamelan',
    });
  } catch (error) {
    console.error('Failed to send to Pushover:', error);
    throw error;
  }
};

// star, fork, public のイベントには紹介文を添える。紹介文を作れなければ、紹介なしで投稿する
const buildMastodonStatus = async (
  entryId: string,
  title: string,
  url: string,
  message: string,
): Promise<{ status: string; readme?: string; }> => {
  const status = `[GH] ${title} ${message}`;

  if (!isIntroductionTarget(entryId)) {
    return { status };
  }

  const repository = parseRepositoryUrl(url);
  if (!repository) {
    console.warn(`Posting without introduction (unexpected repository URL): ${url}`);
    return { status };
  }

  let result: IntroductionResult;
  try {
    result = await generateIntroduction(repository);
  } catch (error) {
    // 応答の形が想定と違うなど、generateIntroduction で拾えなかった例外でも紹介なしで投稿する
    console.warn('Posting without introduction (unexpected-error):', error);
    return { status };
  }
  if (!result.ok) {
    console.warn(`Posting without introduction (${result.reason}):`, result.detail);
    return { status, readme: result.readme };
  }

  // GitHub の名前の上限を前提にすると、最大でも約490字（fork のイベント）で収まる。タイトルはフィード次第なので、確認は残す
  const statusWithIntroduction = `[GH] ✨ ${result.introduction} > ${title} ${message}`;
  const length = [...statusWithIntroduction.replace(message, 'x'.repeat(MASTODON_URL_LENGTH))].length;
  if (length > MASTODON_MAX_LENGTH) {
    console.warn(`Posting without introduction (too long: ${length} characters):`, result.introduction);
    return { status, readme: result.readme };
  }

  console.info('Posting with introduction:', result.introduction);
  return { status: statusWithIntroduction, readme: result.readme };
};

const buildMessage = (title: string, url: string): string => {
  const found = title.match(/^([^ ]+) started following/);

  if (found) {
    return `https://github.com/${found[1]}`;
  }

  return url;
};
