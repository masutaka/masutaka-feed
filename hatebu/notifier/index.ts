import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { createRestAPIClient } from 'masto';
import { Context, SQSEvent } from 'aws-lambda';
import { generateSummary, SummaryResult } from './summary';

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
// DynamoDB の読み込み（3秒）・Bedrock（15秒）・DynamoDB の書き込み（3秒）と合わせて58秒にし、Timeout（60秒）に収める
const MASTODON_TIMEOUT_MS = 37_000;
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

// ダイジェストに載せる投稿の内容。digest/index.ts の HatebuPost と合わせること
interface Post {
  author: string;
  comment: string;
  title: string;
  url: string;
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

  const status = await buildStatus(entryId, author, comment, title, url);
  try {
    const response = await postToMastodon(status);

    console.info('Successfully posted to Mastodon:', response);
  } catch (error) {
    console.error('Failed to process entry:', error);
    throw error;
  }

  await recordPost(entryId, { author, comment, title, url });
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

/* eslint-disable @typescript-eslint/naming-convention -- DynamoDB の API と、テーブルの属性名に合わせる */
// Subscriber が書いた記事の本文を読む。取得できなかったエントリーにはない。
// ConsistentRead にするのは、Subscriber が SQS に送る直前に書いた本文を、結果整合性の読み込みでは読めないことがあるため。
// 読めなくても投げ直さないのは、要約なしで投稿すれば済むため
const readSource = async (entryId: string): Promise<string | undefined> => {
  try {
    const result = await dynamoClient.send(new GetCommand({
      TableName: STATE_TABLE_NAME,
      Key: { entry_id: entryId },
      ProjectionExpression: '#source',
      // source は DynamoDB の予約語のため
      ExpressionAttributeNames: { '#source': 'source' },
      ConsistentRead: true,
    }), { abortSignal: AbortSignal.timeout(DYNAMODB_TIMEOUT_MS) });
    return result.Item?.source as string | undefined;
  } catch (error) {
    console.warn('Failed to read source (ignored):', error);
    return undefined;
  }
};

// 投げ直さないのは、投稿は済んでいて、SQS の再試行で二重に投稿されるため。記録できなければダイジェストに載らないだけで済む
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
  entryId: string,
  author: string,
  comment: string,
  title: string,
  url: string,
): Promise<string> => {
  const status = `[B!] id:${author} ${comment} > ${title} ${url}`.replace(/ +/g, ' ');

  if (comment.trim() !== '') {
    return status;
  }

  const article = await readSource(entryId);
  if (article === undefined) {
    console.warn('Posting without summary (no-article):', url);
    return status;
  }

  let result: SummaryResult;
  try {
    result = await generateSummary(title, article);
  } catch (error) {
    // 投げ直さないのは、FIFO キューで後続の投稿がすべて止まるため
    console.warn('Posting without summary (unexpected-error):', error);
    return status;
  }
  if (!result.ok) {
    console.warn(`Posting without summary (${result.reason}):`, result.detail);
    return status;
  }

  // 長さを確かめずに添えないのは、タイトルの長さがフィード次第のため
  const statusWithSummary = `[B!] ✨ ${result.summary} > id:${author} ${title} ${url}`.replace(/ +/g, ' ');
  const length = [...statusWithSummary.replace(url, 'x'.repeat(MASTODON_URL_LENGTH))].length;
  if (length > MASTODON_MAX_LENGTH) {
    console.warn(`Posting without summary (too long: ${length} characters):`, result.summary);
    return status;
  }

  console.info('Posting with summary:', result.summary);
  return statusWithSummary;
};
