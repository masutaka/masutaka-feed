import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createRestAPIClient } from 'masto';
import { Context, SQSEvent } from 'aws-lambda';
import { fetchArticleText } from './article';
import { ARTICLE_TIMEOUT_MS, generateSummary, SummaryResult } from './summary';

// hatebu/subscriber/index.ts の QueueMessage と合わせること
interface QueueMessage {
  entryId: string;
  entryAuthor: string;
  entryComment: string;
  entryTitle: string;
  entryUrl: string;
}

const MASTODON_URL = process.env.MASTODON_URL!;
const MASTODON_ACCESS_TOKEN = process.env.MASTODON_ACCESS_TOKEN!;
const STATE_TABLE_NAME = process.env.STATE_TABLE_NAME!;

// Lambda の Timeout まで待たないのは、投稿は済んだのに応答が遅れてタイムアウトすると、SQS の再試行で二重に投稿されるため。
// 記事（10秒）・Bedrock（15秒）・DynamoDB（3秒）と合わせて58秒にし、Timeout（60秒）に収める。
// 記事は、コメントがなければ投稿の前に、あれば投稿の後に取得し、どちらでも1回だけになる
const MASTODON_TIMEOUT_MS = 30_000;
const DYNAMODB_TIMEOUT_MS = 3_000;

// hatebu/subscriber/index.ts の ttl と合わせること
const POST_TTL_SECONDS = 30 * 24 * 60 * 60;

// URL を実際の長さで数えないのは、Mastodon が長さによらず23文字と数えるため（インスタンスの configuration.statuses.characters_reserved_per_url）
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

// ダイジェストに載せる投稿の内容。source は記事の本文。digest/index.ts の HatebuPost と合わせること
interface Post {
  author: string;
  comment: string;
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
    console.info('Starting Hatebu notifier with message:', message);

    const { entryId, entryAuthor, entryComment, entryTitle, entryUrl } = message;
    await processEntry(entryId, entryAuthor, entryComment, entryTitle, entryUrl);
  }
};

const processEntry = async (
  entryId: string,
  author: string,
  comment: string,
  title: string,
  url: string,
): Promise<void> => {
  console.info(`Processing entry for Hatebu: ${url}`);

  const { status, article } = await buildStatus(author, comment, title, url);
  try {
    const response = await postToMastodon(status);

    console.info('Successfully posted to Mastodon:', response);
  } catch (error) {
    console.error('Failed to process entry:', error);
    throw error;
  }

  const source = article ?? (comment.trim() !== '' ? await fetchSource(url) : undefined);
  await recordPost(entryId, { author, comment, title, url, ...(source !== undefined && { source }) });
};

// 投稿の前に取得しないのは、要約に使わない取得で投稿を遅らせないため。
// BEDROCK_ENABLED が false で取得しないのは、ダイジェストも総括を作らず、本文を使わないため
const fetchSource = async (url: string): Promise<string | undefined> => {
  if (process.env.BEDROCK_ENABLED === 'false') {
    return undefined;
  }
  try {
    return await fetchArticleText(url, AbortSignal.timeout(ARTICLE_TIMEOUT_MS));
  } catch (error) {
    console.warn('Recording without article:', error);
    return undefined;
  }
};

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

// 要約をコメントの位置に置かないのは、ブックマークした人のコメントと見分けられるようにするため
const buildStatus = async (
  author: string,
  comment: string,
  title: string,
  url: string,
): Promise<{ status: string; article?: string; }> => {
  const status = `[B!] id:${author} ${comment} > ${title} ${url}`.replace(/ +/g, ' ');

  if (comment.trim() !== '') {
    return { status };
  }

  let result: SummaryResult;
  try {
    result = await generateSummary(url, title);
  } catch (error) {
    // 投げ直さないのは、FIFO キューで後続の投稿がすべて止まるため
    console.warn('Posting without summary (unexpected-error):', error);
    return { status };
  }
  if (!result.ok) {
    console.warn(`Posting without summary (${result.reason}):`, result.detail);
    return { status, article: result.article };
  }

  // 長さを確かめずに添えないのは、タイトルの長さがフィード次第のため
  const statusWithSummary = `[B!] ✨ ${result.summary} > id:${author} ${title} ${url}`.replace(/ +/g, ' ');
  const length = [...statusWithSummary.replace(url, 'x'.repeat(MASTODON_URL_LENGTH))].length;
  if (length > MASTODON_MAX_LENGTH) {
    console.warn(`Posting without summary (too long: ${length} characters):`, result.summary);
    return { status, article: result.article };
  }

  console.info('Posting with summary:', result.summary);
  return { status: statusWithSummary, article: result.article };
};
