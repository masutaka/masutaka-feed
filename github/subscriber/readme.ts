/**
 * star, fork, public のイベントのリポジトリの README を取得する。Notifier の紹介文と、ダイジェストの総括の材料にする
 */

import { PermanentError, withRetry } from './retry';

export interface Repository {
  owner: string;
  name: string;
}

const README_MAX_BYTES = 16 * 1024;

// 本文の受信まで含めた1回の取得にかける。リトライを合わせて最大27秒（5秒 × 4回 + 待ち7秒）になる
const README_TIMEOUT_MS = 5_000;

// owner は英数字とハイフン、リポジトリ名は英数字と「.」「_」「-」だけを許す
const REPOSITORY_URL_REGEXP = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

// タイトルで判断しないのは、表示用の文言が変わりうるため
export const isReadmeTarget = (entryId: string): boolean =>
  /^tag:github\.com,2008:(?:star|ForkEvent|visibility_repo)\//.test(entryId);

export const parseRepositoryUrl = (url: string): Repository | undefined => {
  const found = url.match(REPOSITORY_URL_REGEXP);
  if (!found || found[2] === '.' || found[2] === '..') {
    return undefined;
  }
  return { owner: found[1], name: found[2] };
};

// README.md がないか、HTML コメントを除くと中身がなければ undefined を返す
export const fetchReadme = async (repository: Repository): Promise<string | undefined> =>
  await withRetry(() => fetchReadmeOnce(repository, AbortSignal.timeout(README_TIMEOUT_MS)));

const fetchReadmeOnce = async (repository: Repository, signal: AbortSignal): Promise<string | undefined> => {
  const url = `https://raw.githubusercontent.com/${repository.owner}/${repository.name}/HEAD/README.md`;
  const response = await fetch(url, { signal });

  if (response.status === 404) {
    return undefined;
  }
  if (!response.ok || !response.body) {
    const message = `README fetch error: HTTP ${response.status}`;
    throw response.status >= 500 ? new Error(message) : new PermanentError(message);
  }

  // 上限で切ってから取り除くことで、切れ目で途切れたコメントも閉じなしとして捨てる
  const readme = removeHtmlComments(await readLimitedText(response.body, README_MAX_BYTES));
  return readme.trim() === '' ? undefined : readme;
};

// GitHub の表示では見えない指示を手軽に仕込めないよう、HTML コメントを取り除く。
// 正規表現は閉じのないコメントが多いと2乗の時間がかかるため、indexOf で線形に走査する。
// 閉じのないコメントは CommonMark と同じく文書の終わりまで続くとみなし、そこから後ろを捨てる
const removeHtmlComments = (text: string): string => {
  let result = '';
  let position = 0;

  for (;;) {
    const start = text.indexOf('<!--', position);
    if (start === -1) {
      return result + text.slice(position);
    }
    result += text.slice(position, start);

    const end = text.indexOf('-->', start + 4);
    if (end === -1) {
      return result;
    }
    position = end + 3;
  }
};

// 上限のバイト数に達したら読み取りをやめる。途中で切れたマルチバイト文字は置換文字になる
const readLimitedText = async (body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> => {
  const chunks: Uint8Array[] = [];
  let total = 0;

  // break で抜けると for await がストリームを cancel するため、残りは受信しない
  for await (const value of body) {
    const chunk = value.subarray(0, maxBytes - total);
    chunks.push(chunk);
    total += chunk.length;
    if (total >= maxBytes) {
      break;
    }
  }

  return new TextDecoder().decode(Buffer.concat(chunks));
};
