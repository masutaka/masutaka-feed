import assert from 'node:assert/strict';
import { afterEach, before, describe, it, mock } from 'node:test';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import Parser from 'rss-parser'; // eslint-disable-line @typescript-eslint/naming-convention

// index.ts は読み込み時に環境変数を読むため、静的に import せず、設定してから動的に import する
process.env.FEED_URL = 'https://github.example/feed.atom';
process.env.STATE_TABLE_NAME = 'github-state';
process.env.QUEUE_URL = 'https://sqs.example/github.fifo';

let handler: typeof import('./index.js').handler;

before(async () => {
  ({ handler } = await import('./index.js'));
});

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
});

interface Item {
  id: string;
  title: string;
  link: string;
}

interface Options {
  // フィードと同じく新しい順に並べる
  items: Item[];
  // 処理済み（processed_at のある項目）のエントリーの ID
  processed?: string[];
  // 項目はあるが processed_at のないエントリーの ID
  unprocessed?: string[];
  // Notifier が投稿したが processed_at のない（post だけがある）項目のエントリーの ID
  posted?: string[];
  readme?: (url: string) => Promise<Response>;
  sqs?: () => Promise<void>;
}

interface Result {
  // DynamoDB・README・SQS を呼んだ順
  calls: string[];
  updates: UpdateCommand['input'][];
  messages: Record<string, unknown>[];
  warnings: string[];
  // handler が投げた例外
  error?: unknown;
}

const STAR: Item = {
  id: 'tag:github.com,2008:star/1',
  title: 'masutaka starred owner/repo',
  link: 'https://github.com/owner/repo',
};

const CREATE: Item = {
  id: 'tag:github.com,2008:CreateEvent/2',
  title: 'masutaka created a repository masutaka/new',
  link: 'https://github.com/masutaka/new',
};

const README_BASE_URL = 'https://raw.githubusercontent.com/owner/repo/HEAD/';
const README_PATH = 'README.md';
const README_URL = `${README_BASE_URL}${README_PATH}`;
const DOT_GITHUB_README_URL = `${README_BASE_URL}.github/README.md`;

// 優先順
const FALLBACK_PATHS = [
  'readme.md', 'Readme.md', 'README', 'README.rst', 'README.adoc', 'README.org', 'README.txt', 'README.ja.md',
  'docs/README.md',
];

// パスごとの応答を返す。書いていないパスは 404 にする
const repositoryOf = (files: Record<string, () => Response>) => async (url: string): Promise<Response> => {
  const path = url.replace(/^.*\/HEAD\//, '');
  return files[path]?.() ?? new Response('Not Found', { status: 404 });
};

// リトライの待ち時間を進めながら、終わるまで待つ。失敗したら、その例外を返す
const settle = async (promise: Promise<void>): Promise<unknown> => {
  let done = false;
  const outcome = promise.then(
    () => {
      done = true;
      return undefined;
    },
    (error: unknown) => {
      done = true;
      return error;
    },
  );
  while (!done) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(1_000);
  }
  return await outcome;
};

// GetItem と同じく、射影した属性だけを返す
const project = (item: Record<string, unknown>, expression: string | undefined): Record<string, unknown> =>
  expression === undefined
    ? item
    : Object.fromEntries(Object.entries(item).filter(([name]) => expression.split(', ').includes(name)));

const run = async (options: Options): Promise<Result> => {
  const result: Result = { calls: [], updates: [], messages: [], warnings: [] };
  const processed = new Set(options.processed ?? []);
  const unprocessed = new Set(options.unprocessed ?? []);
  const posted = new Set(options.posted ?? []);
  const readme = options.readme ?? repositoryOf({ [README_PATH]: () => new Response('# README') });
  const sqs = options.sqs ?? (async () => {});

  mock.timers.enable({ apis: ['setTimeout'] });
  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', (...args: unknown[]) => {
    result.warnings.push(args.map(String).join(' '));
  });

  mock.method(Parser.prototype, 'parseURL', async (url: string) => {
    assert.equal(url, process.env.FEED_URL);
    return { items: options.items };
  });

  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const { url } = new Request(input);
    result.calls.push(`readme:${url}`);
    return await readme(url);
  });

  const storedItemOf = (entryId: string): Record<string, unknown> | undefined => {
    if (processed.has(entryId)) {
      return { entry_id: entryId, processed_at: 1 };
    }
    if (posted.has(entryId)) {
      return { entry_id: entryId, post: {} };
    }
    return unprocessed.has(entryId) ? { entry_id: entryId } : undefined;
  };

  mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: GetCommand | UpdateCommand) => {
    assert.equal(command.input.TableName, 'github-state');
    const entryId = command.input.Key!.entry_id as string;
    if (command instanceof GetCommand) {
      result.calls.push(`get:${entryId}`);
      const item = storedItemOf(entryId);
      return item ? { Item: project(item, command.input.ProjectionExpression) } : {};
    }
    result.calls.push(`update:${entryId}`);
    result.updates.push(command.input);
    return {};
  });

  mock.method(SQSClient.prototype, 'send', async (command: SendMessageCommand) => {
    const message = JSON.parse(command.input.MessageBody!) as Record<string, unknown>;
    result.calls.push(`sqs:${message.entryId as string}`);
    await sqs();
    assert.equal(command.input.QueueUrl, process.env.QUEUE_URL);
    assert.equal(command.input.MessageGroupId, 'github');
    result.messages.push(message);
    return {};
  });

  result.error = await settle(handler());
  return result;
};

// 項目に書いた属性。ttl は実行の時刻で変わるため、数値であることだけを確かめて取り除く
const attributesOf = (input: UpdateCommand['input']): Record<string, unknown> => {
  const names = input.ExpressionAttributeNames ?? {};
  const attributes: Record<string, unknown> = {};
  for (const assignment of input.UpdateExpression!.replace(/^SET /, '').split(', ')) {
    const [name, value] = assignment.split(' = ');
    attributes[names[name] ?? name] = input.ExpressionAttributeValues![value];
  }
  if ('ttl' in attributes) {
    assert.equal(typeof attributes.ttl, 'number');
    delete attributes.ttl;
  }
  return attributes;
};

const sourceOf = (result: Result, entryId = STAR.id): unknown =>
  result.updates
    .map(attributesOf)
    .find((attributes) => (attributes.entry_data as Item | undefined)?.id === entryId)
    ?.source;

describe('新着の判定', () => {
  it('processed_at のある項目は新着としない', async () => {
    const result = await run({ items: [STAR], processed: [STAR.id] });
    assert.deepEqual(result.calls, [`get:${STAR.id}`]);
  });

  it('processed_at がなくても、Notifier が投稿済み（post がある）なら新着としない', async () => {
    const result = await run({ items: [STAR], posted: [STAR.id] });
    assert.deepEqual(result.calls, [`get:${STAR.id}`]);
  });

  it('項目があっても processed_at と post がなければ新着とする', async () => {
    const result = await run({ items: [STAR], unprocessed: [STAR.id] });
    assert.deepEqual(result.messages.map(({ entryId }) => entryId), [STAR.id]);
  });
});

describe('処理の順番', () => {
  it('新着の README をすべて取得してから、古い順に、項目の書き込み・SQS への送信・processed_at の書き込みをする', async () => {
    const newer = { ...STAR, id: 'tag:github.com,2008:star/3', link: 'https://github.com/owner/newer' };
    const result = await run({ items: [newer, CREATE, STAR] });
    assert.deepEqual(result.calls, [
      `get:${STAR.id}`, `get:${CREATE.id}`, `get:${newer.id}`,
      `readme:${DOT_GITHUB_README_URL}`, `readme:${README_URL}`,
      'readme:https://raw.githubusercontent.com/owner/newer/HEAD/.github/README.md',
      'readme:https://raw.githubusercontent.com/owner/newer/HEAD/README.md',
      `update:${STAR.id}`, `sqs:${STAR.id}`, `update:${STAR.id}`,
      `update:${CREATE.id}`, `sqs:${CREATE.id}`, `update:${CREATE.id}`,
      `update:${newer.id}`, `sqs:${newer.id}`, `update:${newer.id}`,
    ]);
  });

  it('README は、エントリーも候補も並列に取得する', async () => {
    const newer = { ...STAR, id: 'tag:github.com,2008:star/3', link: 'https://github.com/owner/newer' };
    const events: string[] = [];
    const readme = async (url: string): Promise<Response> => {
      events.push(`start:${url}`);
      await new Promise((resolve) => setImmediate(resolve));
      events.push(`end:${url}`);
      return new Response('# README');
    };
    await run({ items: [newer, STAR], readme });
    assert.deepEqual(events.map((event) => event.split(':')[0]), [
      'start', 'start', 'start', 'start', 'end', 'end', 'end', 'end',
    ]);
  });

  it('項目には、フィードのエントリー・README・ttl を書き、processed_at は送信の後に書く', async () => {
    const result = await run({ items: [STAR] });
    assert.deepEqual(result.updates.map(attributesOf), [
      { entry_data: STAR, source: '# README' },
      { processed_at: result.updates[1].ExpressionAttributeValues![':processedAt'] },
    ]);
    assert.equal(typeof result.updates[1].ExpressionAttributeValues![':processedAt'], 'number');
  });

  it('SQS への送信が失敗したら、processed_at を書かずにエラーにする', async () => {
    const result = await run({ items: [STAR], sqs: async () => { throw new Error('ServiceUnavailable'); } });
    assert.ok(result.error instanceof Error);
    assert.deepEqual(result.calls, [
      `get:${STAR.id}`,
      `readme:${DOT_GITHUB_README_URL}`, `readme:${README_URL}`,
      `update:${STAR.id}`, `sqs:${STAR.id}`,
    ]);
  });
});

describe('SQS のメッセージ', () => {
  it('README を入れずに、エントリーの ID・タイトル・URL を送る', async () => {
    const result = await run({ items: [STAR] });
    assert.deepEqual(result.messages, [{ entryId: STAR.id, entryTitle: STAR.title, entryUrl: STAR.link }]);
  });

  it('相対パスの URL は、完全な URL にして送る', async () => {
    const result = await run({ items: [{ ...CREATE, link: '/masutaka/new' }] });
    assert.deepEqual(result.messages.map(({ entryUrl }) => entryUrl), ['https://github.com/masutaka/new']);
  });
});

describe('README を取得するイベント', () => {
  for (const kind of ['star', 'ForkEvent', 'visibility_repo']) {
    it(`${kind} のイベントでは取得する`, async () => {
      const entry = { ...STAR, id: `tag:github.com,2008:${kind}/1` };
      const result = await run({ items: [entry] });
      assert.equal(sourceOf(result, entry.id), '# README');
    });
  }

  it('ほかのイベントでは取得しない', async () => {
    const result = await run({ items: [CREATE] });
    assert.ok(!result.calls.some((call) => call.startsWith('readme:')));
    assert.equal(sourceOf(result, CREATE.id), undefined);
  });

  it('相対パスの URL でも取得する', async () => {
    const result = await run({ items: [{ ...STAR, link: '/owner/repo' }] });
    assert.equal(sourceOf(result), '# README');
  });

  const unexpected = [
    'https://github.com/owner/repo/issues',
    'https://example.com/owner/repo',
    'https://github.com/owner/..',
    'https://github.com/-owner/repo',
  ];
  for (const link of unexpected) {
    it(`${link} のようなリポジトリでない URL では取得しない`, async () => {
      const result = await run({ items: [{ ...STAR, link }] });
      assert.ok(!result.calls.some((call) => call.startsWith('readme:')));
      assert.equal(result.messages.length, 1);
    });
  }
});

describe('HTML コメントの除去', () => {
  const sourceOfReadme = async (text: string): Promise<unknown> =>
    sourceOf(await run({ items: [STAR], readme: async () => new Response(text) }));

  it('複数のコメントを取り除く', async () => {
    assert.equal(await sourceOfReadme('a<!-- x -->b<!--\ny\n-->c'), 'abc');
  });

  it('閉じのないコメントから後ろを捨てる', async () => {
    assert.equal(await sourceOfReadme('a<!-- x -->b<!-- y'), 'ab');
  });

  it('16 KiB を超えた分は捨てる', async () => {
    assert.equal(await sourceOfReadme(`${'a'.repeat(16 * 1024)}b`), 'a'.repeat(16 * 1024));
  });

  it('16 KiB の境界をまたぐコメントは、閉じのないコメントとして捨てる', async () => {
    assert.equal(await sourceOfReadme(`${'a'.repeat(16 * 1024 - 5)}<!-- x -->b`), 'a'.repeat(16 * 1024 - 5));
  });

  it('コメントだけの README は、README なしとする', async () => {
    assert.equal(await sourceOfReadme('<!-- x -->\n'), undefined);
  });
});

describe('README を探す順番', () => {
  const ok = (text: string) => (): Response => new Response(text);
  const forbidden = (): Response => new Response('Forbidden', { status: 403 });

  const requestedPaths = (result: Result): string[] =>
    result.calls
      .filter((call) => call.startsWith('readme:'))
      .map((call) => call.replace(`readme:${README_BASE_URL}`, ''));

  const search = async (files: Record<string, () => Response>): Promise<Result> =>
    await run({ items: [STAR], readme: repositoryOf(files) });

  const PRIMARY_PATHS = ['.github/README.md', 'README.md'];

  it('.github/README.md と README.md の両方があれば、.github/README.md を使う', async () => {
    const result = await search({ '.github/README.md': ok('dot github'), 'README.md': ok('root') });
    assert.equal(sourceOf(result), 'dot github');
    assert.deepEqual(requestedPaths(result), PRIMARY_PATHS);
  });

  for (const [path, other] of [PRIMARY_PATHS, PRIMARY_PATHS.toReversed()]) {
    it(`${path} だけがあれば、それを使い、残りの候補を取得しない`, async () => {
      const result = await search({ [path]: ok('found') });
      assert.equal(sourceOf(result), 'found');
      assert.deepEqual(requestedPaths(result), PRIMARY_PATHS);
    });

    it(`${other} の取得に失敗しても、${path} があれば使う`, async () => {
      const result = await search({ [path]: ok('found'), [other]: forbidden });
      assert.equal(sourceOf(result), 'found');
      assert.deepEqual(requestedPaths(result), PRIMARY_PATHS);
    });

    it(`${path} が 404 で、${other} の取得に失敗したら、残りの候補を取得せずに README なしで送る`, async () => {
      const result = await search({ [other]: forbidden, 'README.rst': ok('rst') });
      assert.equal(sourceOf(result), undefined);
      assert.deepEqual(requestedPaths(result), PRIMARY_PATHS);
      assert.equal(result.messages.length, 1);
    });
  }

  for (const [index, path] of FALLBACK_PATHS.entries()) {
    it(`どちらも 404 なら、残りの候補から探し、${path} より優先順位の高いものがなければ ${path} を使う`, async () => {
      const files = Object.fromEntries(FALLBACK_PATHS.slice(index).map((name) => [name, ok(name)]));
      const result = await search(files);
      assert.equal(sourceOf(result), path);
      assert.deepEqual(requestedPaths(result), [...PRIMARY_PATHS, ...FALLBACK_PATHS]);
    });
  }

  it('残りの候補の一部の取得に失敗しても、見つかったものを使う', async () => {
    const result = await search({ 'readme.md': forbidden, 'README.rst': ok('rst') });
    assert.equal(sourceOf(result), 'rst');
  });

  for (const path of ['.github/README.md', 'readme.md']) {
    it(`使うと決めた ${path} に中身がなければ、ほかの候補を使わずに README なしで送る`, async () => {
      const lower = path === 'readme.md' ? 'README.rst' : 'README.md';
      const result = await search({ [path]: ok('<!-- x -->\n'), [lower]: ok('lower') });
      assert.equal(sourceOf(result), undefined);
      assert.equal(result.messages.length, 1);
      assert.deepEqual(result.warnings, []);
    });
  }

  it('すべての候補が 404 なら、リポジトリの URL をログに出し、README なしで送る', async () => {
    const result = await search({});
    assert.equal(sourceOf(result), undefined);
    assert.equal(result.messages.length, 1);
    assert.deepEqual(result.warnings, ['No README found: https://github.com/owner/repo']);
  });

  it('残りの候補の一部の取得に失敗し、ほかが 404 なら、見つからなかったというログは出さない', async () => {
    const result = await search({ 'README.rst': forbidden });
    assert.equal(sourceOf(result), undefined);
    assert.equal(result.messages.length, 1);
    assert.ok(!result.warnings.some((warning) => warning.startsWith('No README found')));
  });
});

describe('README を取得できなくても、README なしで送る', () => {
  const failing = [
    ['README がない', async () => new Response('Not Found', { status: 404 })],
    ['README の取得がエラーを返す', async () => new Response('Error', { status: 500 })],
    ['README の取得が失敗する', async () => { throw new TypeError('fetch failed'); }],
  ] as const;
  for (const [name, readme] of failing) {
    it(name, async () => {
      const result = await run({ items: [STAR], readme });
      assert.equal(sourceOf(result), undefined);
      assert.deepEqual(result.messages.map(({ entryId }) => entryId), [STAR.id]);
    });
  }
});

describe('README の取得のリトライ', () => {
  const countOf = (result: Result): number => result.calls.filter((call) => call === `readme:${README_URL}`).length;

  const sequence = (...responses: (() => Response)[]): (url: string) => Promise<Response> => {
    let index = 0;
    return repositoryOf({ [README_PATH]: () => responses[Math.min(index++, responses.length - 1)]() });
  };

  it('5xx なら、リトライして取得する', async () => {
    const readme = sequence(() => new Response('Error', { status: 503 }), () => new Response('# README'));
    const result = await run({ items: [STAR], readme });
    assert.equal(countOf(result), 2);
    assert.equal(sourceOf(result), '# README');
  });

  it('通信エラーなら、リトライして取得する', async () => {
    const readme = sequence(() => { throw new TypeError('fetch failed'); }, () => new Response('# README'));
    const result = await run({ items: [STAR], readme });
    assert.equal(countOf(result), 2);
    assert.equal(sourceOf(result), '# README');
  });

  it('リトライは3回までにする', async () => {
    const result = await run({ items: [STAR], readme: async () => new Response('Error', { status: 500 }) });
    assert.equal(countOf(result), 4);
  });

  for (const status of [403, 404]) {
    it(`${status} ならリトライしない`, async () => {
      const result = await run({ items: [STAR], readme: async () => new Response('Error', { status }) });
      assert.equal(countOf(result), 1);
    });
  }
});
