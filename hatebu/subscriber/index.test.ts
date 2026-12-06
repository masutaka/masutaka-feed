import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo, BlockList, IPVersion } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import Parser from 'rss-parser'; // eslint-disable-line @typescript-eslint/naming-convention

// index.ts は読み込み時に環境変数を読むため、静的に import せず、設定してから動的に import する
process.env.FEED_URL = 'https://b.hatena.example/favorite.rss';
process.env.STATE_TABLE_NAME = 'hatebu-state';
process.env.QUEUE_URL = 'https://sqs.example/hatebu.fifo';

let handler: typeof import('./index.js').handler;

type ArticleHandler = (request: IncomingMessage, response: ServerResponse) => void;
let articleHandler: ArticleHandler;
let server: Server;
let port: number;

before(async () => {
  ({ handler } = await import('./index.js'));

  server = createServer((request, response) => articleHandler(request, response));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  articleHandler = html('<p>本文</p>');
});

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
  // keep-alive の接続が残ると、次のテストで名前解決されず、私的 IP の拒否を確かめられないため
  server.closeAllConnections();
});

interface Item {
  'rdf:about': string;
  title: string;
  link: string;
  'dc:creator': string;
  contentSnippet: string;
}

interface Options {
  // フィードと同じく新しい順に並べる。省くと、記事のサーバーを指すエントリーを1件だけにする
  items?: Item[];
  // 処理済み（processed_at のある項目）のエントリーの ID
  processed?: string[];
  // Notifier が投稿したが processed_at のない（post だけがある）項目のエントリーの ID
  posted?: string[];
  // 私的 IP の拒否から外すアドレス。テストの記事はループバックのサーバーから返すため
  allowedAddresses?: string[];
}

interface Result {
  // DynamoDB・記事・SQS を呼んだ順
  calls: string[];
  updates: UpdateCommand['input'][];
  messages: Record<string, unknown>[];
  warnings: string[];
  // handler が投げた例外
  error?: unknown;
}

const html = (body: string, contentType = 'text/html; charset=utf-8'): ArticleHandler => (_request, response) => {
  response.writeHead(200, { 'Content-Type': contentType });
  response.end(body);
};

const articleUrl = (path = '/article'): string => `http://localhost:${port}${path}`;

const itemOf = (overrides: Partial<Item> = {}): Item => ({
  'rdf:about': 'https://b.hatena.ne.jp/someone/1',
  title: '記事のタイトル',
  link: articleUrl(),
  'dc:creator': 'someone',
  contentSnippet: '',
  ...overrides,
});

const allowAddresses = (addresses: string[]): void => {
  const original = BlockList.prototype.check;
  mock.method(BlockList.prototype, 'check', function (this: BlockList, address: string, type?: IPVersion): boolean {
    return addresses.includes(address) ? false : original.call(this, address, type);
  });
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

const run = async (options: Options = {}): Promise<Result> => {
  const result: Result = { calls: [], updates: [], messages: [], warnings: [] };
  const processed = new Set(options.processed ?? []);
  const posted = new Set(options.posted ?? []);
  allowAddresses(options.allowedAddresses ?? ['127.0.0.1', '::1']);

  const originalArticleHandler = articleHandler;
  articleHandler = (request, response) => {
    result.calls.push(`article:${request.url}`);
    originalArticleHandler(request, response);
  };

  mock.timers.enable({ apis: ['setTimeout'] });
  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', (...args: unknown[]) => {
    result.warnings.push(args.map(String).join(' '));
  });

  mock.method(Parser.prototype, 'parseURL', async (url: string) => {
    assert.equal(url, process.env.FEED_URL);
    return { items: options.items ?? [itemOf()] };
  });

  const storedItemOf = (entryId: string): Record<string, unknown> | undefined => {
    if (processed.has(entryId)) {
      return { entry_id: entryId, processed_at: 1 };
    }
    return posted.has(entryId) ? { entry_id: entryId, post: {} } : undefined;
  };

  mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: GetCommand | UpdateCommand) => {
    assert.equal(command.input.TableName, 'hatebu-state');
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
    assert.equal(command.input.QueueUrl, process.env.QUEUE_URL);
    assert.equal(command.input.MessageGroupId, 'hatebu');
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

const sourceOf = (result: Result, entryId = itemOf()['rdf:about']): unknown =>
  result.updates
    .map(attributesOf)
    .find((attributes) => (attributes.entry_data as Item | undefined)?.['rdf:about'] === entryId)
    ?.source;

const articleCountOf = (result: Result): number => result.calls.filter((call) => call.startsWith('article:')).length;

describe('新着の判定', () => {
  it('processed_at のある項目は新着とせず、記事も取得しない', async () => {
    const item = itemOf();
    const result = await run({ processed: [item['rdf:about']] });
    assert.deepEqual(result.calls, [`get:${item['rdf:about']}`]);
  });

  it('processed_at がなくても、Notifier が投稿済み（post がある）なら新着とせず、記事も取得しない', async () => {
    const item = itemOf();
    const result = await run({ posted: [item['rdf:about']] });
    assert.deepEqual(result.calls, [`get:${item['rdf:about']}`]);
  });
});

describe('処理の順番', () => {
  // テストのサーバーのポートが決まってから作る
  const older = (): Item => itemOf({ 'rdf:about': 'https://b.hatena.ne.jp/someone/1', link: articleUrl('/older') });
  const newer = (): Item => itemOf({ 'rdf:about': 'https://b.hatena.ne.jp/someone/2', link: articleUrl('/newer') });

  it('新着の記事をすべて取得してから、古い順に、項目の書き込み・SQS への送信・processed_at の書き込みをする', async () => {
    const result = await run({ items: [newer(), older()] });
    const [olderId, newerId] = [older()['rdf:about'], newer()['rdf:about']];
    assert.deepEqual(result.calls.slice(0, 2), [`get:${olderId}`, `get:${newerId}`]);
    assert.deepEqual(result.calls.slice(2, 4).toSorted(), ['article:/newer', 'article:/older']);
    assert.deepEqual(result.calls.slice(4), [
      `update:${olderId}`, `sqs:${olderId}`, `update:${olderId}`,
      `update:${newerId}`, `sqs:${newerId}`, `update:${newerId}`,
    ]);
  });

  it('記事は並列に取得する', async () => {
    const pending: ServerResponse[] = [];
    articleHandler = (_request, response) => {
      pending.push(response);
      // 両方の取得が届いてから応答する。順に取得すると、2件目が届かずに止まる
      if (pending.length === 2) {
        for (const waiting of pending) {
          html('<p>本文</p>')(_request, waiting);
        }
      }
    };
    const result = await run({ items: [newer(), older()] });
    assert.equal(sourceOf(result, older()['rdf:about']), '本文');
    assert.equal(sourceOf(result, newer()['rdf:about']), '本文');
  });

  it('項目には、フィードのエントリー・記事の本文・ttl を書き、processed_at は送信の後に書く', async () => {
    const item = itemOf();
    const result = await run({ items: [item] });
    const [saved, processed] = result.updates.map(attributesOf);
    assert.deepEqual(saved, { entry_data: item, source: '本文' });
    assert.deepEqual(Object.keys(processed), ['processed_at']);
  });
});

describe('SQS のメッセージ', () => {
  it('記事の本文を入れずに、エントリーの ID・ブックマークした人・コメント・タイトル・URL を送る', async () => {
    const item = itemOf({ contentSnippet: 'コメント' });
    const result = await run({ items: [item] });
    assert.deepEqual(result.messages, [{
      entryId: item['rdf:about'],
      entryAuthor: 'someone',
      entryComment: 'コメント',
      entryTitle: '記事のタイトル',
      entryUrl: item.link,
    }]);
  });
});

describe('記事の本文', () => {
  const sourceOfHtml = async (body: string, contentType?: string): Promise<unknown> => {
    articleHandler = html(body, contentType);
    return sourceOf(await run());
  };

  it('コメントがあっても取得する', async () => {
    const result = await run({ items: [itemOf({ contentSnippet: 'コメント' })] });
    assert.equal(sourceOf(result), '本文');
  });

  it('タグと、本文にならない要素を取り除く', async () => {
    const body = '<html><head><title>t</title><style>x</style></head><body>' +
      '<script>x</script><p>あ<b>い</b></p><!-- x --><noscript>x</noscript><p>う</p></body></html>';
    assert.equal(await sourceOfHtml(body), 'あ い う');
  });

  it('article の要素があれば、そこから後ろを使う', async () => {
    assert.equal(await sourceOfHtml('<div>メニュー</div><article><p>本文</p></article>'), '本文');
  });

  it('main の要素があれば、そこから後ろを使う', async () => {
    assert.equal(await sourceOfHtml('<div>ヘッダー</div><main><p>本文</p></main>'), '本文');
  });

  it('文字参照を戻す', async () => {
    assert.equal(await sourceOfHtml('<p>&lt;a&gt; &amp; &quot;b&quot; &#39;c&#39; &#x3042;&nbsp;d</p>'), '<a> & "b" \'c\' あ d');
  });

  it('--!> で閉じたコメントも取り除く', async () => {
    assert.equal(await sourceOfHtml('<p>あ</p><!-- x --!><p>い</p>'), 'あ い');
  });

  it('閉じのない要素は、そこから後ろを捨てる', async () => {
    assert.equal(await sourceOfHtml('<p>本文</p><script>x'), '本文');
  });

  it('3000字を超えた分は捨てる', async () => {
    assert.equal(await sourceOfHtml(`<p>${'あ'.repeat(3000)}い</p>`), 'あ'.repeat(3000));
  });

  it('Content-Type の charset で読む', async () => {
    const body = Buffer.from([0x82, 0xa0]); // Shift_JIS の「あ」
    articleHandler = (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=Shift_JIS' });
      response.end(body);
    };
    assert.equal(sourceOf(await run()), 'あ');
  });

  it('meta の charset で読む', async () => {
    const body = Buffer.concat([Buffer.from('<meta charset="EUC-JP"><p>'), Buffer.from([0xa4, 0xa2]), Buffer.from('</p>')]);
    articleHandler = (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(body);
    };
    assert.equal(sourceOf(await run()), 'あ');
  });

  it('リダイレクトをたどる', async () => {
    articleHandler = (request, response) => {
      if (request.url === '/article') {
        response.writeHead(301, { location: '/moved' });
        response.end();
        return;
      }
      html('<p>移動先</p>')(request, response);
    };
    assert.equal(sourceOf(await run()), '移動先');
  });
});

describe('私的 IP などの判定', () => {
  let isBlockedAddress: typeof import('./article.js').isBlockedAddress;

  before(async () => {
    ({ isBlockedAddress } = await import('./article.js'));
  });

  const blocked = [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '192.0.0.1', '192.168.0.1',
    '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'fc00::1', 'fe80::1', 'ff02::1',
  ];
  for (const address of blocked) {
    it(`${address} は拒否する`, () => {
      assert.equal(isBlockedAddress(address), true);
    });
  }

  const allowed = ['8.8.8.8', '104.18.28.7', '172.66.162.107', '192.0.66.2', '::ffff:8.8.8.8', '2001:4860:4860::8888'];
  for (const address of allowed) {
    it(`${address} は拒否しない`, () => {
      assert.equal(isBlockedAddress(address), false);
    });
  }
});

describe('取得してはいけない URL は、取得もリトライもせずに本文なしで送る', () => {
  const assertNotFetched = (result: Result, entryId?: string): void => {
    assert.equal(articleCountOf(result), 0);
    assert.equal(sourceOf(result, entryId), undefined);
    assert.equal(result.messages.length, 1);
  };

  it('名前解決したアドレスが私的 IP', async () => {
    assertNotFetched(await run({ allowedAddresses: [] }));
  });

  it('IP アドレスで書かれた私的 IP', async () => {
    assertNotFetched(await run({ items: [itemOf({ link: `http://127.0.0.2:${port}/article` })] }));
  });

  it('IPv6 の IP アドレスで書かれた私的 IP', async () => {
    assertNotFetched(await run({ items: [itemOf({ link: `http://[::1]:${port}/article` })], allowedAddresses: [] }));
  });

  it('リダイレクト先が私的 IP', async () => {
    articleHandler = (_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.2:${port}/` });
      response.end();
    };
    const result = await run();
    assert.equal(articleCountOf(result), 1);
    assert.equal(sourceOf(result), undefined);
  });

  it('http と https 以外', async () => {
    assertNotFetched(await run({ items: [itemOf({ link: 'ftp://example.com/article' })] }));
  });

  it('URL として読めない', async () => {
    assertNotFetched(await run({ items: [itemOf({ link: 'not a url' })] }));
  });
});

describe('記事の取得のタイムアウト', () => {
  it('本文の受信が止まっても、中断して例外になる', { timeout: 5_000 }, async () => {
    const { fetchArticleText } = await import('./article.js');
    allowAddresses(['127.0.0.1', '::1']);
    articleHandler = (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.flushHeaders();
    };
    await assert.rejects(fetchArticleText(new URL(articleUrl()), AbortSignal.timeout(100)));
  });
});

describe('記事を取得できなくても、本文なしで送る', () => {
  const assertWithoutSource = (result: Result): void => {
    assert.equal(sourceOf(result), undefined);
    assert.equal(result.messages.length, 1);
  };

  it('HTML ではない', async () => {
    articleHandler = html('%PDF-1.7', 'application/pdf');
    const result = await run();
    assertWithoutSource(result);
    assert.equal(articleCountOf(result), 1);
  });

  it('本文がない', async () => {
    articleHandler = html('<script>x</script>');
    assertWithoutSource(await run());
  });

  it('記事の取得がエラーを返す', async () => {
    articleHandler = (_request, response) => {
      response.writeHead(500);
      response.end();
    };
    assertWithoutSource(await run());
  });
});

describe('記事の取得のリトライ', () => {
  const failingTimes = (count: number, fail: ArticleHandler): ArticleHandler => {
    let failed = 0;
    return (request, response) => {
      if (failed++ < count) {
        fail(request, response);
        return;
      }
      html('<p>本文</p>')(request, response);
    };
  };

  const serverError: ArticleHandler = (_request, response) => {
    response.writeHead(503);
    response.end();
  };

  it('5xx なら、リトライして取得する', async () => {
    articleHandler = failingTimes(1, serverError);
    const result = await run();
    assert.equal(articleCountOf(result), 2);
    assert.equal(sourceOf(result), '本文');
  });

  it('通信エラーなら、リトライして取得する', async () => {
    articleHandler = failingTimes(1, (request) => {
      request.socket.destroy();
    });
    const result = await run();
    assert.equal(articleCountOf(result), 2);
    assert.equal(sourceOf(result), '本文');
  });

  it('リトライは3回までにする', async () => {
    articleHandler = serverError;
    const result = await run();
    assert.equal(articleCountOf(result), 4);
    assert.equal(sourceOf(result), undefined);
  });

  for (const status of [403, 404]) {
    it(`${status} ならリトライしない`, async () => {
      articleHandler = (_request, response) => {
        response.writeHead(status);
        response.end();
      };
      const result = await run();
      assert.equal(articleCountOf(result), 1);
    });
  }

  it('リダイレクトが多すぎるならリトライしない', async () => {
    articleHandler = (_request, response) => {
      response.writeHead(302, { location: '/article' });
      response.end();
    };
    const result = await run();
    // 最初の取得と、3回までのリダイレクト
    assert.equal(articleCountOf(result), 4);
    assert.equal(sourceOf(result), undefined);
  });
});
