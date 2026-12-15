import { MAX_RESPONSE_BYTES, type Transport } from "./judge.ts";

export function judgeTransport(endpoint: string, controller: AbortController): Transport {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    endpoint,
    fetch: async (url, init) => {
      try {
        const response = await fetch(url, {
          ...init,
          signal: controller.signal,
          redirect: "error",
        });
        const reader = response.body?.getReader();
        const decoder = new TextDecoder();
        let text = "";
        let size = 0;
        if (reader) {
          try {
            while (true) {
              const chunk = await reader.read();
              if (chunk.done) break;
              size += chunk.value.byteLength;
              if (size > MAX_RESPONSE_BYTES)
                return { status: response.status, ok: response.ok, text: "" };
              text += decoder.decode(chunk.value, { stream: true });
            }
          } finally {
            void reader.cancel().catch(() => {});
          }
        }
        return { status: response.status, ok: response.ok, text: text + decoder.decode() };
      } finally {
        clearTimeout(timer);
      }
    },
    sleep: (ms) =>
      new Promise((resolve) => {
        timer = setTimeout(() => {
          resolve();
          controller.abort();
        }, ms);
      }),
  };
}
