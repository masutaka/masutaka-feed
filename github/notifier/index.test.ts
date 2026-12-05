import assert from 'node:assert/strict';
import { afterEach, before, describe, it, mock } from 'node:test';
import type { Context, SQSEvent } from 'aws-lambda';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const MASTODON_URL = 'https://mastodon.example';

// index.ts と introduction.ts は読み込み時に環境変数を読むため、静的に import せず、設定してから動的に import する。
// 正規表現を空にしないのは、空の正規表現がすべてに一致するため
process.env.ITEM_TITLE_IGNORE_REGEXP = '(?!)';
process.env.ITEM_URL_IGNORE_REGEXP = '(?!)';
process.env.ITEM_TITLE_PUSHOVER_REGEXP = '(?!)';
process.env.MASTODON_URL = MASTODON_URL;
process.env.MASTODON_ACCESS_TOKEN = 'dummy';
process.env.PUSHOVER_USER_KEY = 'dummy';
process.env.PUSHOVER_APP_TOKEN = 'dummy';
process.env.BEDROCK_MODEL_ID = 'dummy';
process.env.STATE_TABLE_NAME = 'github-state';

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
  entryTitle: string;
  entryUrl: string;
}

interface Fakes {
  // Subscriber が項目の source 属性に書いた README。undefined なら属性がない
  source: string | undefined;
  // DynamoDB の読み込み
  dynamodbRead: () => Promise<void>;
  // Bedrock の応答の本文（JSON の文字列）
  bedrock: () => Promise<string>;
  // DynamoDB への書き込み
  dynamodb: () => Promise<void>;
}

interface Result {
  statuses: string[];
  readmes: string[];
  // DynamoDB から読んだ項目
  reads: GetCommand['input'][];
  // DynamoDB に書き足した投稿の記録
  posts: { entryId: string; post: Record<string, unknown>; }[];
  // DynamoDB への書き込み
  updates: UpdateCommand['input'][];
  warnings: string[];
}

const STAR: Entry = {
  entryId: 'tag:github.com,2008:star/1',
  entryTitle: 'masutaka starred owner/repo',
  entryUrl: 'https://github.com/owner/repo',
};

const claudeResponse = (text: string, stopReason = 'end_turn'): string => JSON.stringify({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Bedrock の Anthropic Messages API のフィールド名に合わせる
  stop_reason: stopReason,
  content: [{ type: 'text', text }],
});

const extractReadme = (command: InvokeModelCommand): string => {
  const body = JSON.parse(command.input.body as string);
  const found = (body.messages[0].content as string).match(/<(readme-[^>]+)>\n([\s\S]*)\n<\/\1>$/);
  assert.ok(found, 'README の区切りが見つからない');
  return found[2];
};

const run = async (entry: Entry, fakes: Partial<Fakes> = {}): Promise<Result> => {
  const result: Result = { statuses: [], readmes: [], reads: [], posts: [], updates: [], warnings: [] };
  const source = 'source' in fakes ? fakes.source : '# README';
  const dynamodbRead = fakes.dynamodbRead ?? (async () => {});
  const bedrock = fakes.bedrock ?? (async () => claudeResponse('紹介文'));
  const dynamodb = fakes.dynamodb ?? (async () => {});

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
    result.readmes.push(extractReadme(command));
    return { body: new TextEncoder().encode(await bedrock()) };
  });

  mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: GetCommand | UpdateCommand) => {
    assert.equal(command.input.TableName, 'github-state');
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

const withIntroduction = (introduction: string, entry = STAR): string =>
  `[GH] ✨ ${introduction} > ${entry.entryTitle} ${entry.entryUrl}`;

const withoutIntroduction = (entry = STAR): string =>
  `[GH] ${entry.entryTitle} ${entry.entryUrl}`;

const assertWithoutIntroduction = (result: Result, reason: string): void => {
  assert.deepEqual(result.statuses, [withoutIntroduction()]);
  assert.ok(
    result.warnings.some((warning) => warning.includes(`(${reason})`)),
    `${reason} の警告がない: ${JSON.stringify(result.warnings)}`
  );
};

describe('README の有無', () => {
  it('README があれば紹介文を添える', async () => {
    const result = await run(STAR);
    assert.deepEqual(result.statuses, [withIntroduction('紹介文')]);
    assert.deepEqual(result.readmes, ['# README']);
  });

  it('README がなければ紹介文を添えず、Bedrock も呼ばない', async () => {
    const entry = { ...STAR, entryId: 'tag:github.com,2008:CreateEvent/1' };
    const result = await run(entry, { source: undefined });
    assert.deepEqual(result.statuses, [withoutIntroduction(entry)]);
    assert.deepEqual(result.readmes, []);
  });
});

describe('README の読み込み', () => {
  it('Subscriber が直前に書いた README を読めるよう、強い整合性で読む', async () => {
    const result = await run(STAR);
    assert.equal(result.reads.length, 1);
    assert.deepEqual(result.reads[0].Key, { entry_id: STAR.entryId }); // eslint-disable-line @typescript-eslint/naming-convention -- テーブルの属性名に合わせる
    assert.equal(result.reads[0].ConsistentRead, true);
  });

  it('読み込みに失敗しても、紹介なしで投稿する', async () => {
    const result = await run(STAR, { dynamodbRead: async () => { throw new Error('ProvisionedThroughputExceededException'); } });
    assert.deepEqual(result.statuses, [withoutIntroduction()]);
    assert.ok(result.warnings.some((warning) => warning.includes('Failed to read source')));
  });

  for (const kind of ['pr_merged', 'publish_release']) {
    it(`${kind} のイベントは、README を読まず、投稿もしない`, async () => {
      const result = await run({ ...STAR, entryId: `tag:github.com,2008:${kind}/1` });
      assert.deepEqual(result.reads, []);
      assert.deepEqual(result.statuses, []);
    });
  }
});

describe('Bedrock を止めたとき', () => {
  it('BEDROCK_ENABLED が false なら紹介文を添えない', async () => {
    process.env.BEDROCK_ENABLED = 'false';
    const result = await run(STAR);
    assertWithoutIntroduction(result, 'bedrock-disabled');
    assert.deepEqual(result.readmes, []);
  });

  it('BEDROCK_ENABLED が true なら紹介文を添える', async () => {
    process.env.BEDROCK_ENABLED = 'true';
    const result = await run(STAR);
    assert.deepEqual(result.statuses, [withIntroduction('紹介文')]);
  });
});

describe('出力の検証', () => {
  // 長い文は字数だけにし、不可視の文字はコードポイントで表す
  const label = (text: string): string => {
    const length = [...text].length;
    if (length > 100) {
      return `${length}字の文`;
    }
    return JSON.stringify(text).replace(/[\p{Cf}\u2028\u2029]/gu, (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}`);
  };

  const rejected = [
    'https://example.com のツール',
    'HTTP://example.com のツール',
    'gemini://example.com のツール',
    'ipfs://example のツール',
    'xmpp:user@example.com のツール',
    'magnet:?xt=urn:btih:x のツール',
    '@user のツール',
    '＠user のツール',
    '#tag のツール',
    '＃tag のツール',
    ':blobcat: のツール',
    'a<b のツール',
    'a>b のツール',
    'a＜b のツール',
    'a＞b のツール',
    'a\nb のツール',
    'a\u0007b のツール',
    'a​b のツール',
    'a\u2028b のツール',
    '',
    ' ',
    'あ'.repeat(121),
  ];
  for (const text of rejected) {
    it(`${label(text)} は使わない`, async () => {
      const result = await run(STAR, { bedrock: async () => claudeResponse(text) });
      assertWithoutIntroduction(result, 'invalid-output');
    });
  }

  const accepted = [
    '12:30:00 に動くツール',
    'example.com のツール',
    'あ'.repeat(120),
    // サロゲートペアも1字と数える
    '𩸽'.repeat(120),
  ];
  for (const text of accepted) {
    it(`${label(text)} は使う`, async () => {
      const result = await run(STAR, { bedrock: async () => claudeResponse(text) });
      assert.deepEqual(result.statuses, [withIntroduction(text)]);
    });
  }

  it('前後の空白は取り除いて使う', async () => {
    const result = await run(STAR, { bedrock: async () => claudeResponse(' 紹介文 ') });
    assert.deepEqual(result.statuses, [withIntroduction('紹介文')]);
  });

  it('末尾の「。」は取り除いて使う', async () => {
    const result = await run(STAR, { bedrock: async () => claudeResponse('紹介文。') });
    assert.deepEqual(result.statuses, [withIntroduction('紹介文')]);
  });

  it('stop_reason が end_turn でなければ使わない', async () => {
    const result = await run(STAR, { bedrock: async () => claudeResponse('紹介文', 'max_tokens') });
    assertWithoutIntroduction(result, 'invalid-output');
  });
});

describe('Mastodon の文字数', () => {
  // 「[GH] ✨ 」「 > 」「 」と URL の23字を合わせて34字
  const introduction = 'あ'.repeat(120);
  const entryOf = (titleLength: number): Entry => ({
    ...STAR,
    entryTitle: 't'.repeat(titleLength),
    // 23字より長い URL でも23字と数えることを確かめる
    entryUrl: `https://github.com/owner/${'r'.repeat(100)}`,
  });

  it('500字ちょうどなら紹介文を添える', async () => {
    const entry = entryOf(500 - 34 - 120);
    const result = await run(entry, { bedrock: async () => claudeResponse(introduction) });
    assert.deepEqual(result.statuses, [withIntroduction(introduction, entry)]);
  });

  it('501字なら紹介なしで投稿する', async () => {
    const entry = entryOf(501 - 34 - 120);
    const result = await run(entry, { bedrock: async () => claudeResponse(introduction) });
    assert.deepEqual(result.statuses, [withoutIntroduction(entry)]);
    assert.ok(result.warnings.some((warning) => warning.includes('(too long: 501 characters)')));
  });
});

describe('紹介文を作れないときは紹介なしで投稿する', () => {
  it('Bedrock の呼び出しが失敗する', async () => {
    const result = await run(STAR, { bedrock: async () => { throw new Error('ThrottlingException'); } });
    assertWithoutIntroduction(result, 'bedrock-failed');
  });

  it('Bedrock の応答の形が崩れている', async () => {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Bedrock の Anthropic Messages API のフィールド名に合わせる
    const result = await run(STAR, { bedrock: async () => JSON.stringify({ stop_reason: 'end_turn' }) });
    assertWithoutIntroduction(result, 'unexpected-error');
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

  it('投稿したら、タイトルと URL を記録する', async () => {
    const result = await run(STAR);
    assert.deepEqual(postsOf(result), [{
      entryId: STAR.entryId,
      post: { title: STAR.entryTitle, url: STAR.entryUrl },
    }]);
  });

  it('started following のイベントは、投稿に使った URL を記録する', async () => {
    const entry = { ...STAR, entryId: 'tag:github.com,2008:FollowEvent/1', entryTitle: 'alice started following bob' };
    const result = await run(entry, { source: undefined });
    assert.deepEqual(postsOf(result), [{
      entryId: entry.entryId,
      post: { title: entry.entryTitle, url: 'https://github.com/alice' },
    }]);
  });

  it('投稿しないイベントは記録しない', async () => {
    const result = await run({ ...STAR, entryId: 'tag:github.com,2008:pr_merged/1' });
    assert.deepEqual(result.posts, []);
  });

  it('post 属性だけを書き、ttl は Subscriber に任せる', async () => {
    const result = await run(STAR);
    assert.deepEqual(result.updates.map((input) => input.UpdateExpression), ['SET post = :post']);
  });

  it('記録に失敗しても、投稿は成功として扱う', async () => {
    const result = await run(STAR, { dynamodb: async () => { throw new Error('ProvisionedThroughputExceededException'); } });
    assert.deepEqual(result.statuses, [withIntroduction('紹介文')]);
    assert.ok(result.warnings.some((warning) => warning.includes('Failed to record post')));
  });
});
