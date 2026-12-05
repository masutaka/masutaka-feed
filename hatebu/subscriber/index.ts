import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { hash } from 'node:crypto';
import Parser from 'rss-parser'; // eslint-disable-line @typescript-eslint/naming-convention
import { fetchArticle } from './article';

interface HatebuFeedItem {
  // favorite.rss 定義

  'rdf:about': string;             // <item rdf:about="...">
  title: string;                   //   <title>...</title>
  link: string;                    //   <link>...</link>
  description: string;             //   <description>...</description>
  'dc:creator': string;            //   <dc:creator>...</dc:creator>
  'dc:date': string;               //   <dc:date>...</dc:date>
  'hatena:bookmarkcount': string;  //   <hatena:bookmarkcount>...</hatena:bookmarkcount>
  'content:encoded': string;       //   <content:encoded>...</content:encoded>
                                   // </item>

  // rss-parser は RSS 1.0 形式の場合、<description> タグの内容を以下のフィールドに自動的に格納する:
  // - content: description の内容（HTML エンティティがデコードされる）
  // - contentSnippet: content から HTML タグを除去したプレーンテキスト
  // はてなブックマークの RSS フィードでは、ユーザーのコメントは description タグに含まれているため、
  // contentSnippet フィールドにコメントのプレーンテキストが格納される。
  contentSnippet: string;
}

// hatebu/notifier/index.ts の QueueMessage と合わせること
interface QueueMessage {
  entryId: string;
  entryAuthor: string;
  entryComment: string;
  entryTitle: string;
  entryUrl: string;
}

interface NewEntry {
  entryId: string;
  item: HatebuFeedItem;
}

const FEED_URL = process.env.FEED_URL!;
const STATE_TABLE_NAME = process.env.STATE_TABLE_NAME!;
const QUEUE_URL = process.env.QUEUE_URL!;

const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqsClient = new SQSClient({});

// FIFO キューはメッセージグループごとに順序を保証するため、グループを 1 つに固定して全体の順序を保つ
const MESSAGE_GROUP_ID = 'hatebu';

export const handler = async (): Promise<void> => {
  console.info('Starting Hatebu feed subscription');

  try {
    const parser = new Parser<object, HatebuFeedItem>();
    const feed = await parser.parseURL(FEED_URL);

    console.info(`Processing ${feed.items.length} feed items`);

    // フィードは新しい順に並んでいるため、古い順に投稿されるよう逆順に処理する
    const entries = await findNewEntries(feed.items.toReversed());

    // 順に取得しないのは、新着が多いときに取得の時間が積み重なるため
    const sources = await Promise.all(entries.map(fetchSource));

    for (const [index, entry] of entries.entries()) {
      await processNewEntry(entry, sources[index]);
    }

    console.info('Feed subscription completed successfully');
  } catch (error) {
    console.error('Error processing feed:', error);
    throw error;
  }
};

const findNewEntries = async (items: HatebuFeedItem[]): Promise<NewEntry[]> => {
  const entries: NewEntry[] = [];

  for (const item of items) {
    const entryId = item['rdf:about']?.trim();
    if (!entryId) {
      console.warn('Skipping item without ID or with empty ID:', item);
      continue;
    }

    if (await checkIfNewEntry(entryId)) {
      entries.push({ entryId, item });
    } else {
      console.info(`Skipping already processed entry: ${entryId}`);
    }
  }

  return entries;
};

// 項目があるかで判定しないのは、項目を書いた後に SQS への送信が失敗したエントリーを、二度と送らなくなるため。
// post も見るのは、送信の後に processed_at を書けなくても、Notifier が投稿済みなら送り直さないため
const checkIfNewEntry = async (entryId: string): Promise<boolean> => {
  try {
    const result = await dynamoClient.send(new GetCommand({
      TableName: STATE_TABLE_NAME,
      Key: { entry_id: entryId },
      ProjectionExpression: 'processed_at, post',
    }));
    return result.Item?.processed_at === undefined && result.Item?.post === undefined;
  } catch (error) {
    console.error(`Error checking entry ${entryId}:`, error);
    throw error;
  }
};

// 取得できなくても本文なしで送る。送信を止めると、後続のエントリーも止まるため
const fetchSource = async ({ item }: NewEntry): Promise<string | undefined> => {
  try {
    return await fetchArticle(item.link);
  } catch (error) {
    console.warn(`Sending without article (${item.link}):`, error);
    return undefined;
  }
};

const processNewEntry = async ({ entryId, item }: NewEntry, source: string | undefined): Promise<void> => {
  console.info(`Processing new entry: ${entryId}`);

  const message: QueueMessage = {
    entryId,
    entryAuthor: item['dc:creator'],
    entryComment: item.contentSnippet,
    entryTitle: item.title,
    entryUrl: item.link,
  };

  try {
    // 送る前に書くのは、送った後だと、書く前に Notifier が動いて本文を読めないことがあるため
    await saveEntry(entryId, item, source);

    await sqsClient.send(new SendMessageCommand({
      QueueUrl: QUEUE_URL,
      MessageBody: JSON.stringify(message),
      MessageGroupId: MESSAGE_GROUP_ID,
      // MessageDeduplicationId は 128 文字までで、使える文字も限られるため、entry ID のハッシュ値を使う
      MessageDeduplicationId: hash('sha256', entryId),
    }));

    await markAsProcessed(entryId);
    console.info(`Successfully processed entry: ${entryId}`);
  } catch (error) {
    console.error(`Failed to process entry ${entryId}:`, error);
    throw error;
  }
};

// PutItem にしないのは、送信の応答だけが失敗して次の実行で書き直すときに、先に動いた Notifier が書き足した属性を消してしまうため。
// ttl をここで書くのは、送信に失敗し続けた項目も、消えずに残り続けないようにするため
const saveEntry = async (entryId: string, item: HatebuFeedItem, source: string | undefined): Promise<void> => {
  const now = Math.floor(Date.now() / 1000);
  try {
    await dynamoClient.send(new UpdateCommand({
      TableName: STATE_TABLE_NAME,
      Key: { entry_id: entryId },
      UpdateExpression: `SET entry_data = :entryData, #ttl = :ttl${source !== undefined ? ', #source = :source' : ''}`,
      // ttl と source は DynamoDB の予約語のため
      ExpressionAttributeNames: { '#ttl': 'ttl', ...(source !== undefined && { '#source': 'source' }) },
      ExpressionAttributeValues: {
        ':entryData': item,
        ':ttl': now + (30 * 24 * 60 * 60),  // 30日後に削除。hatebu/notifier/index.ts の POST_TTL_SECONDS と合わせること
        ...(source !== undefined && { ':source': source }),
      },
    }));
  } catch (error) {
    console.error(`Error saving entry ${entryId}:`, error);
    throw error;
  }
};

const markAsProcessed = async (entryId: string): Promise<void> => {
  try {
    await dynamoClient.send(new UpdateCommand({
      TableName: STATE_TABLE_NAME,
      Key: { entry_id: entryId },
      UpdateExpression: 'SET processed_at = :processedAt',
      ExpressionAttributeValues: { ':processedAt': Math.floor(Date.now() / 1000) },
    }));
  } catch (error) {
    console.error(`Error marking entry ${entryId} as processed:`, error);
    throw error;
  }
};
