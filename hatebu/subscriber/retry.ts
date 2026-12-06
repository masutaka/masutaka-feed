import { setTimeout } from 'node:timers/promises';

// やり直しても結果が変わらない失敗。リトライしない
export class PermanentError extends Error {}

// github/subscriber/retry.ts と合わせること
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

// 通信エラー・タイムアウト・5xx など、PermanentError 以外の失敗は、間隔を倍にしながら3回までリトライする
export const withRetry = async <T>(attempt: () => Promise<T>): Promise<T> => {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof PermanentError) {
        throw error;
      }
      console.warn(`Retrying in ${delay} ms:`, error);
    }
    await setTimeout(delay);
  }
  return await attempt();
};
