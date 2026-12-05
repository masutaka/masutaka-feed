import assert from 'node:assert/strict';
import { afterEach, before, describe, it, mock } from 'node:test';
import type { Context, SQSEvent } from 'aws-lambda';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const MASTODON_URL = 'https://mastodon.example';

// index.ts と summary.ts は読み込み時に環境変数を読むため、静的に import せず、設定してから動的に import する
process.env.MASTODON_URL = MASTODON_URL;
process.env.MASTODON_ACCESS_TOKEN = 'dummy';
process.env.BEDROCK_MODEL_ID = 'dummy';
process.env.STATE_TABLE_NAME = 'hatebu-state';

let handler: typeof import('./index.js').handler;

before(async () => {
  ({ handler } = await import('./index.js'));
});

afterEach(() => {
  mock.restoreAll();
  delete process.env.BEDROCK_ENABLED;
});

interface Entry {
  entryId: string;
  entryAuthor: string;
  entryComment: string;
  entryTitle: string;
  entryUrl: string;
}

interface Options {
  // Subscriber が項目の source 属性に書いた記事の本文。undefined なら属性がない
  source?: string | undefined;
  // DynamoDB の読み込み
  dynamodbRead?: () => Promise<void>;
  // Bedrock の応答の本文（JSON の文字列）
  bedrock?: () => Promise<string>;
  // DynamoDB への書き込み
  dynamodb?: () => Promise<void>;
}

interface Result {
  statuses: string[];
  materials: string[];
  // DynamoDB から読んだ項目
  reads: GetCommand['input'][];
  // DynamoDB に書き足した投稿の記録
  posts: { entryId: string; post: Record<string, unknown>; }[];
  // DynamoDB への書き込み
  updates: UpdateCommand['input'][];
  warnings: string[];
}

const entryOf = (overrides: Partial<Entry> = {}): Entry => ({
  entryId: 'https://b.hatena.ne.jp/someone/1',
  entryAuthor: 'someone',
  entryComment: '',
  entryTitle: '記事のタイトル',
  entryUrl: 'https://example.com/article',
  ...overrides,
});

const claudeResponse = (text: string, stopReason = 'end_turn'): string => JSON.stringify({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Bedrock の Anthropic Messages API のフィールド名に合わせる
  stop_reason: stopReason,
  content: [{ type: 'text', text }],
});

const extractMaterial = (command: InvokeModelCommand): string => {
  const body = JSON.parse(command.input.body as string);
  const found = (body.messages[0].content as string).match(/<(article-[^>]+)>\n([\s\S]*)\n<\/\1>$/);
  assert.ok(found, '記事の区切りが見つからない');
  return found[2];
};

const run = async (entry: Entry, options: Options = {}): Promise<Result> => {
  const result: Result = { statuses: [], materials: [], reads: [], posts: [], updates: [], warnings: [] };
  const source = 'source' in options ? options.source : '本文';
  const dynamodbRead = options.dynamodbRead ?? (async () => {});
  const bedrock = options.bedrock ?? (async () => claudeResponse('要約'));
  const dynamodb = options.dynamodb ?? (async () => {});

  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', (...args: unknown[]) => {
    result.warnings.push(args.map(String).join(' '));
  });

  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const request = new Request(input);
    if (request.url.startsWith(`${MASTODON_URL}/`)) {
      result.statuses.push(((await request.json()) as { status: string; }).status);
      return Response.json({ id: '1' });
    }
    throw new Error(`Unexpected fetch: ${request.url}`);
  });

  // Bedrock の SDK は fetch を使わないため、クライアントの send を差し替える
  mock.method(BedrockRuntimeClient.prototype, 'send', async (command: InvokeModelCommand) => {
    result.materials.push(extractMaterial(command));
    return { body: new TextEncoder().encode(await bedrock()) };
  });

  mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: GetCommand | UpdateCommand) => {
    assert.equal(command.input.TableName, 'hatebu-state');
    if (command instanceof GetCommand) {
      result.reads.push(command.input);
      await dynamodbRead();
      // eslint-disable-next-line @typescript-eslint/naming-convention -- DynamoDB の API のフィールド名に合わせる
      return { Item: source !== undefined ? { source } : {} };
    }
    await dynamodb();
    result.updates.push(command.input);
    result.posts.push({
      entryId: command.input.Key!.entry_id as string,
      post: command.input.ExpressionAttributeValues![':post'] as Record<string, unknown>,
    });
    return {};
  });

  // eslint-disable-next-line @typescript-eslint/naming-convention -- SQS のイベントのフィールド名に合わせる
  const event = { Records: [{ body: JSON.stringify(entry) }] } as SQSEvent;
  await handler(event, {} as Context);
  return result;
};

const withSummary = (summary: string, entry = entryOf()): string =>
  `[B!] ✨ ${summary} > id:${entry.entryAuthor} ${entry.entryTitle} ${entry.entryUrl}`;

const withoutSummary = (entry = entryOf()): string =>
  `[B!] id:${entry.entryAuthor} > ${entry.entryTitle} ${entry.entryUrl}`;

const assertWithoutSummary = (result: Result, reason: string, entry = entryOf()): void => {
  assert.deepEqual(result.statuses, [withoutSummary(entry)]);
  assert.ok(
    result.warnings.some((warning) => warning.includes(`(${reason})`)),
    `${reason} の警告がない: ${JSON.stringify(result.warnings)}`
  );
};

describe('コメントの有無', () => {
  it('コメントがあれば、要約せずにコメントを添えて投稿する', async () => {
    const entry = entryOf({ entryComment: 'あとで読む' });
    const result = await run(entry);
    assert.deepEqual(result.statuses, [`[B!] id:someone あとで読む > 記事のタイトル ${entry.entryUrl}`]);
    assert.deepEqual(result.materials, []);
  });

  it('コメントがなければ、要約を添えて投稿する', async () => {
    const result = await run(entryOf());
    assert.deepEqual(result.statuses, [withSummary('要約')]);
  });
});

describe('記事の本文', () => {
  it('タイトルと、Subscriber が書いた本文を渡す', async () => {
    const result = await run(entryOf());
    assert.deepEqual(result.materials, ['タイトル: 記事のタイトル\n\n本文']);
  });

  it('Subscriber が直前に書いた本文を読めるよう、強い整合性で読む', async () => {
    const entry = entryOf();
    const result = await run(entry);
    assert.equal(result.reads.length, 1);
    assert.deepEqual(result.reads[0].Key, { entry_id: entry.entryId }); // eslint-disable-line @typescript-eslint/naming-convention -- テーブルの属性名に合わせる
    assert.equal(result.reads[0].ConsistentRead, true);
  });

  it('コメントがあれば、本文を読まない', async () => {
    const result = await run(entryOf({ entryComment: 'あとで読む' }));
    assert.deepEqual(result.reads, []);
  });

  it('本文がなければ、要約なしで投稿する', async () => {
    const result = await run(entryOf(), { source: undefined });
    assertWithoutSummary(result, 'no-article');
    assert.deepEqual(result.materials, []);
  });

  it('読み込みに失敗しても、要約なしで投稿する', async () => {
    const result = await run(entryOf(), { dynamodbRead: async () => { throw new Error('ProvisionedThroughputExceededException'); } });
    assertWithoutSummary(result, 'no-article');
    assert.ok(result.warnings.some((warning) => warning.includes('Failed to read source')));
  });
});

describe('Bedrock を止めたとき', () => {
  it('BEDROCK_ENABLED が false なら要約を添えない', async () => {
    process.env.BEDROCK_ENABLED = 'false';
    const result = await run(entryOf());
    assertWithoutSummary(result, 'bedrock-disabled');
    assert.deepEqual(result.materials, []);
  });

  it('BEDROCK_ENABLED が true なら要約を添える', async () => {
    process.env.BEDROCK_ENABLED = 'true';
    const result = await run(entryOf());
    assert.deepEqual(result.statuses, [withSummary('要約')]);
  });
});

describe('出力の検証', () => {
  const rejected = [
    'https://example.com の記事',
    '@user の記事',
    '#tag の記事',
    ':blobcat: の記事',
    'a>b の記事',
    'a\nb の記事',
    '',
    'あ'.repeat(251),
  ];
  for (const text of rejected) {
    it(`${JSON.stringify(text.length > 100 ? `${text.length}字の文` : text)} は使わない`, async () => {
      const result = await run(entryOf(), { bedrock: async () => claudeResponse(text) });
      assertWithoutSummary(result, 'invalid-output');
    });
  }

  it('250字までは使う', async () => {
    const summary = 'あ'.repeat(250);
    const result = await run(entryOf(), { bedrock: async () => claudeResponse(summary) });
    assert.deepEqual(result.statuses, [withSummary(summary)]);
  });

  it('文の間の「。」は残し、末尾の「。」は取り除いて使う', async () => {
    const result = await run(entryOf(), { bedrock: async () => claudeResponse(' 一文目。二文目。 ') });
    assert.deepEqual(result.statuses, [withSummary('一文目。二文目')]);
  });

  it('stop_reason が end_turn でなければ使わない', async () => {
    const result = await run(entryOf(), { bedrock: async () => claudeResponse('要約', 'max_tokens') });
    assertWithoutSummary(result, 'invalid-output');
  });
});

describe('Mastodon の文字数', () => {
  // 「[B!] ✨ 」「 > 」「id:someone 」「 」と URL の23字を合わせて45字
  const summary = 'あ'.repeat(250);
  const entryWithTitle = (titleLength: number): Entry => entryOf({
    entryTitle: 't'.repeat(titleLength),
    // 23字より長い URL でも23字と数えることを確かめる
    entryUrl: `https://example.com/${'a'.repeat(100)}`,
  });

  it('500字ちょうどなら要約を添える', async () => {
    const entry = entryWithTitle(500 - 45 - 250);
    const result = await run(entry, { bedrock: async () => claudeResponse(summary) });
    assert.deepEqual(result.statuses, [withSummary(summary, entry)]);
  });

  it('501字なら要約なしで投稿する', async () => {
    const entry = entryWithTitle(501 - 45 - 250);
    const result = await run(entry, { bedrock: async () => claudeResponse(summary) });
    assert.deepEqual(result.statuses, [withoutSummary(entry)]);
    assert.ok(result.warnings.some((warning) => warning.includes('(too long: 501 characters)')));
  });
});

describe('要約を作れないときは要約なしで投稿する', () => {
  it('記事の内容が読み取れないと答える', async () => {
    assertWithoutSummary(await run(entryOf(), { bedrock: async () => claudeResponse('NO_SUMMARY') }), 'unreadable-article');
  });

  it('Bedrock の呼び出しが失敗する', async () => {
    const result = await run(entryOf(), { bedrock: async () => { throw new Error('ThrottlingException'); } });
    assertWithoutSummary(result, 'bedrock-failed');
  });

  it('Bedrock の応答の形が崩れている', async () => {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Bedrock の Anthropic Messages API のフィールド名に合わせる
    const result = await run(entryOf(), { bedrock: async () => JSON.stringify({ stop_reason: 'end_turn' }) });
    assertWithoutSummary(result, 'unexpected-error');
  });
});

describe('投稿の記録', () => {
  // 投稿の時刻は実行のたびに変わるため、数値であることだけを確かめて取り除く
  const postsOf = (result: Result): { entryId: string; post: Record<string, unknown>; }[] =>
    result.posts.map(({ entryId, post }) => {
      const { posted_at: postedAt, ...rest } = post;
      assert.equal(typeof postedAt, 'number');
      return { entryId, post: rest };
    });

  const postOf = (entry: Entry): Record<string, unknown> => ({
    author: entry.entryAuthor,
    comment: entry.entryComment,
    title: entry.entryTitle,
    url: entry.entryUrl,
  });

  it('投稿したら、ブックマークした人・コメント・タイトル・URL を記録する', async () => {
    const entry = entryOf();
    const result = await run(entry);
    assert.deepEqual(postsOf(result), [{ entryId: entry.entryId, post: postOf(entry) }]);
  });

  it('コメントがあっても、同じく記録する', async () => {
    const entry = entryOf({ entryComment: 'コメント' });
    const result = await run(entry);
    assert.deepEqual(postsOf(result), [{ entryId: entry.entryId, post: postOf(entry) }]);
  });

  it('post 属性だけを書き、ttl は Subscriber に任せる', async () => {
    const result = await run(entryOf());
    assert.deepEqual(result.updates.map((input) => input.UpdateExpression), ['SET post = :post']);
  });

  it('記録に失敗しても、投稿は成功として扱う', async () => {
    const result = await run(entryOf(), { dynamodb: async () => { throw new Error('ProvisionedThroughputExceededException'); } });
    assert.deepEqual(result.statuses, [withSummary('要約')]);
    assert.ok(result.warnings.some((warning) => warning.includes('Failed to record post')));
  });
});
