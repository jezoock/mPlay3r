/** Fetches and reads an answer. The request is aborted if the whole answer, body included, does not arrive in time. */
export async function fetchInTime<T>(
  fetcher: typeof fetch,
  url: string,
  timeoutMs: number,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`No answer after ${timeoutMs / 1000} s`));
      controller.abort();
    }, timeoutMs);
  });
  const request = async () => {
    const response = await fetcher(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return read(response);
  };
  try {
    // The race also covers a fetcher which ignores the signal.
    return await Promise.race([deadline, request()]);
  } finally {
    clearTimeout(timer);
  }
}
