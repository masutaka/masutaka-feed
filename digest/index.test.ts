import assert from 'node:assert/strict';
import { afterEach, before, describe, it, mock } from 'node:test';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';

// index.ts と overview.ts は読み込み時に環境変数を読むため、静的に import せず、設定してから動的に import する
process.env.GITHUB_STATE_TABLE_NAME = 'github-state';
process.env.HATEBU_STATE_TABLE_NAME = 'hatebu-state';
process.env.DIGEST_TOPIC_ARN = 'arn:aws:sns:ap-northeast-1:123456789012:digest';
process.env.BEDROCK_MODEL_ID = 'dummy';

let handler: typeof import('./index.js').handler;

before(async () => {
  ({ handler } = await import('./index.js'));
});

afterEach(() => {
  mock.restoreAll();
  mock.timers.reset();
  delete process.env.BEDROCK_ENABLED;
});

// 2026-11-29 7:00 JST に動いたとして、前日の 2026-11-28 0:00〜24:00 JST を対象にする
const NOW = new Date('2026-11-29T07:00:00+09:00');
const START = Date.parse('2026-11-28T00:00:00+09:00') / 1000;
const END = Date.parse('2026-11-29T00:00:00+09:00') / 1000;

// source は、Subscriber が書いた source 属性として返す
type Post = Record<string, unknown>;

interface Options {
  // テーブルごとの Scan の結果。配列の要素ひとつが1ページ
  github?: Post[][];
  hatebu?: Post[][];
  // Bedrock の応答の本文（JSON の文字列）
  bedrock?: () => Promise<string>;
  // 手動実行のイベント
  event?: { date?: string; };
}

interface Scan {
  tableName: string;
  values: Record<string, unknown>;
  projection: string;
  names?: Record<string, string>;
}

interface Result {
  scans: Scan[];
  materials: string[];
  messages: { subject: string; message: string; }[];
  warnings: string[];
}

const claudeResponse = (text: string, stopReason = 'end_turn'): string => JSON.stringify({
  // eslint-disable-next-line @typescript-eslint/naming-convention -- Bedrock の Anthropic Messages API のフィールド名に合わせる
  stop_reason: stopReason,
  content: [{ type: 'text', text }],
});

const extractMaterial = (command: InvokeModelCommand): string => {
  const body = JSON.parse(command.input.body as string);
  const found = (body.messages[0].content as string).match(/<(posts-[^>]+)>\n([\s\S]*)\n<\/\1>$/);
  assert.ok(found, '投稿の区切りが見つからない');
  return found[2];
};

const run = async (options: Options = {}): Promise<Result> => {
  const result: Result = { scans: [], materials: [], messages: [], warnings: [] };
  const pages: Record<string, Post[][]> = {
    'github-state': options.github ?? [[]],
    'hatebu-state': options.hatebu ?? [[]],
  };
  const bedrock = options.bedrock ?? (async () => claudeResponse('総括'));

  mock.timers.enable({ apis: ['Date'], now: NOW });
  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', (...args: unknown[]) => {
    result.warnings.push(args.map(String).join(' '));
  });

  mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: ScanCommand) => {
    const tableName = command.input.TableName!;
    result.scans.push({
      tableName,
      values: command.input.ExpressionAttributeValues!,
      projection: command.input.ProjectionExpression!,
      names: command.input.ExpressionAttributeNames,
    });
    const page = Number(command.input.ExclusiveStartKey?.page ?? 0);
    const tablePages = pages[tableName];
    return {
      // eslint-disable-next-line @typescript-eslint/naming-convention -- DynamoDB の API のフィールド名に合わせる
      Items: tablePages[page].map(({ source, ...post }) => ({ post, ...(source !== undefined && { source }) })),
      // eslint-disable-next-line @typescript-eslint/naming-convention -- DynamoDB の API のフィールド名に合わせる
      LastEvaluatedKey: page + 1 < tablePages.length ? { page: page + 1 } : undefined,
    };
  });

  mock.method(BedrockRuntimeClient.prototype, 'send', async (command: InvokeModelCommand) => {
    result.materials.push(extractMaterial(command));
    return { body: new TextEncoder().encode(await bedrock()) };
  });

  mock.method(SNSClient.prototype, 'send', async (command: PublishCommand) => {
    assert.equal(command.input.TopicArn, process.env.DIGEST_TOPIC_ARN);
    result.messages.push({ subject: command.input.Subject!, message: command.input.Message! });
    return {};
  });

  await handler(options.event ?? {});
  return result;
};

/* eslint-disable @typescript-eslint/naming-convention -- テーブルの属性名に合わせる */
const STAR: Post = {
  posted_at: START + 60,
  title: 'masutaka starred owner/repo',
  url: 'https://github.com/owner/repo',
  source: '# README',
};
const CREATE: Post = {
  posted_at: START + 30,
  title: 'masutaka created a repository masutaka/new',
  url: 'https://github.com/masutaka/new',
};
const BOOKMARK: Post = {
  posted_at: START + 90,
  author: 'someone',
  comment: '',
  title: '記事のタイトル',
  url: 'https://example.com/article',
  source: '記事の本文',
};
const COMMENTED: Post = {
  posted_at: START + 10,
  author: 'another',
  comment: 'コメント',
  title: 'コメント付きの記事',
  url: 'https://example.com/commented',
};
/* eslint-enable @typescript-eslint/naming-convention */

const LIST = `■ GitHub
- masutaka created a repository masutaka/new
  https://github.com/masutaka/new
- masutaka starred owner/repo
  https://github.com/owner/repo

■ はてなブックマーク
- id:another コメント > コメント付きの記事
  https://example.com/commented
- id:someone > 記事のタイトル
  https://example.com/article`;

const ALL: Options = { github: [[STAR, CREATE]], hatebu: [[BOOKMARK, COMMENTED]] };

describe('対象の期間', () => {
  it('前日の 0:00〜24:00（JST）に投稿したものを、両方のテーブルから読む', async () => {
    const result = await run(ALL);
    assert.deepEqual(
      result.scans.map(({ tableName, values }) => ({ tableName, values })),
      [
        { tableName: 'github-state', values: { ':start': START, ':end': END } },
        { tableName: 'hatebu-state', values: { ':start': START, ':end': END } },
      ],
    );
  });

  it('post 属性と source 属性を読む', async () => {
    const result = await run(ALL);
    for (const { projection, names } of result.scans) {
      assert.deepEqual(
        projection.split(', ').map((name) => names?.[name] ?? name).toSorted(),
        ['post', 'source'],
      );
    }
  });

  it('件名に前日の日付を入れる', async () => {
    const result = await run(ALL);
    assert.equal(result.messages[0].subject, 'masutaka-feed digest 2026-11-28');
  });

  it('Scan の続きのページも読む', async () => {
    const result = await run({ github: [[STAR], [CREATE]], hatebu: [[BOOKMARK, COMMENTED]] });
    assert.equal(result.scans.length, 3);
    assert.ok(result.messages[0].message.endsWith(`${LIST}\n`));
  });

  it('1件もなければ、0件とだけ書いて送り、Bedrock は呼ばない', async () => {
    const result = await run();
    assert.deepEqual(result.messages, [{
      subject: 'masutaka-feed digest 2026-11-28',
      message: '2026-11-28 のダイジェスト（GitHub 0件、はてなブックマーク 0件）\n',
    }]);
    assert.deepEqual(result.materials, []);
  });
});

describe('本文', () => {
  it('AI の総括と、投稿の古い順に並べた一覧を送る', async () => {
    const result = await run(ALL);
    assert.equal(result.messages[0].message, `2026-11-28 のダイジェスト（GitHub 2件、はてなブックマーク 2件）

✨ AI による総括
総括

${LIST}
`);
  });

  it('総括の材料には、本文があれば本文を、なければタイトルとコメントを渡す', async () => {
    const result = await run(ALL);
    assert.equal(result.materials.length, 1);
    const [material] = result.materials;
    assert.ok(material.includes('# README'));
    assert.ok(material.includes('記事の本文'));
    assert.ok(material.includes('masutaka created a repository masutaka/new'));
    assert.ok(material.includes('コメント付きの記事'));
    assert.ok(material.includes('コメント'));
  });

  it('総括の材料に渡す本文は、1件あたり4000字までにする', async () => {
    const result = await run({ github: [[{ ...STAR, source: `${'𩸽'.repeat(4000)}あ` }]] });
    const [material] = result.materials;
    assert.ok(material.includes('𩸽'.repeat(4000)));
    assert.ok(!material.includes('あ'));
  });

  describe('本文の合計を15万字までにする', () => {
    const bookmarksWithSource = (count: number, source: string): Post[] =>
      Array.from({ length: count }, (_, i) => ({ ...BOOKMARK, url: `https://example.com/${i}`, source }));

    it('本文のあるエントリーで均等に割った字数で切る', async () => {
      const result = await run({ hatebu: [bookmarksWithSource(50, `${'あ'.repeat(3000)}い`)] });
      const [material] = result.materials;
      assert.equal(material.split('あ'.repeat(3000)).length - 1, 50);
      assert.ok(!material.includes('い'));
    });

    it('均等に割った字数が4000字より多ければ、4000字で切る', async () => {
      const result = await run({ hatebu: [bookmarksWithSource(37, `${'あ'.repeat(4000)}い`)] });
      const [material] = result.materials;
      assert.equal(material.split('あ'.repeat(4000)).length - 1, 37);
      assert.ok(!material.includes('い'));
    });

    it('本文のないエントリーは、割る数に入れない', async () => {
      const result = await run({
        github: [Array.from({ length: 20 }, () => CREATE)],
        hatebu: [bookmarksWithSource(37, 'あ'.repeat(4000))],
      });
      const [material] = result.materials;
      assert.equal(material.split('あ'.repeat(4000)).length - 1, 37);
    });
  });

  it('片方だけでも送る', async () => {
    const result = await run({ hatebu: [[BOOKMARK]] });
    assert.equal(result.messages[0].message, `2026-11-28 のダイジェスト（GitHub 0件、はてなブックマーク 1件）

✨ AI による総括
総括

■ はてなブックマーク
- id:someone > 記事のタイトル
  https://example.com/article
`);
  });
});

describe('総括を作れないときは一覧だけで送る', () => {
  const assertListOnly = (result: Result, reason: string): void => {
    assert.equal(result.messages[0].message, `2026-11-28 のダイジェスト（GitHub 2件、はてなブックマーク 2件）

${LIST}
`);
    assert.ok(
      result.warnings.some((warning) => warning.includes(`(${reason})`)),
      `${reason} の警告がない: ${JSON.stringify(result.warnings)}`,
    );
  };

  it('BEDROCK_ENABLED が false なら、Bedrock を呼ばない', async () => {
    process.env.BEDROCK_ENABLED = 'false';
    const result = await run(ALL);
    assertListOnly(result, 'bedrock-disabled');
    assert.deepEqual(result.materials, []);
  });

  it('Bedrock の呼び出しが失敗する', async () => {
    const result = await run({ ...ALL, bedrock: async () => { throw new Error('ThrottlingException'); } });
    assertListOnly(result, 'bedrock-failed');
  });

  it('stop_reason が end_turn でない', async () => {
    const result = await run({ ...ALL, bedrock: async () => claudeResponse('総括', 'max_tokens') });
    assertListOnly(result, 'invalid-output');
  });

  it('総括が空', async () => {
    const result = await run({ ...ALL, bedrock: async () => claudeResponse(' ') });
    assertListOnly(result, 'invalid-output');
  });

  it('Bedrock の応答の形が崩れている', async () => {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Bedrock の Anthropic Messages API のフィールド名に合わせる
    const result = await run({ ...ALL, bedrock: async () => JSON.stringify({ stop_reason: 'end_turn' }) });
    assertListOnly(result, 'unexpected-error');
  });
});

describe('総括の検証', () => {
  const rejected = [
    'https://example.com を見よ',
    'HTTP://example.com を見よ',
    'www.example.com を見よ',
    'example.com/login を見よ',
    'sub.example.co.jp/path を見よ',
  ];
  for (const text of rejected) {
    it(`URL らしき文字列を含む「${text}」は使わず、一覧だけで送る`, async () => {
      const result = await run({ ...ALL, bedrock: async () => claudeResponse(text) });
      assert.ok(!result.messages[0].message.includes('AI による総括'));
      assert.ok(result.warnings.some((warning) => warning.includes('(invalid-output)')));
    });
  }

  for (const text of ['Node.js と README.md の話題', '3.14 倍の高速化']) {
    it(`「${text}」は使う`, async () => {
      const result = await run({ ...ALL, bedrock: async () => claudeResponse(text) });
      assert.ok(result.messages[0].message.includes(`✨ AI による総括\n${text}\n`));
    });
  }
});

describe('手動実行で対象日を指定する', () => {
  const startOf = (date: string): number => Date.parse(`${date}T00:00:00+09:00`) / 1000;

  it('指定した日の 0:00〜24:00（JST）を対象にする', async () => {
    const result = await run({ event: { date: '2026-11-20' } });
    assert.deepEqual(result.scans[0].values, { ':start': startOf('2026-11-20'), ':end': startOf('2026-11-21') });
    assert.equal(result.messages[0].subject, 'masutaka-feed digest 2026-11-20');
  });

  it('TTL の30日以内なら指定できる', async () => {
    const result = await run({ event: { date: '2026-10-31' } });
    assert.equal(result.messages[0].subject, 'masutaka-feed digest 2026-10-31');
  });

  const invalid = [
    ['形式が違う', '2026-11-1'],
    ['形式が違う', '20261120'],
    ['実在しない', '2026-02-30'],
    ['実在しない', '2026-13-01'],
    ['TTL の30日より前', '2026-10-30'],
    ['今日', '2026-11-29'],
    ['未来', '2026-11-30'],
  ];
  for (const [label, date] of invalid) {
    it(`${label}日付（${date}）はエラーにし、送らない`, async () => {
      await assert.rejects(run({ event: { date } }), /Invalid date/);
    });
  }
});
