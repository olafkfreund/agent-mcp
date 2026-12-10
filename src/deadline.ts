export async function within<T, F>(
  task: Promise<T>,
  deadlineAt: number,
  fallback: () => F,
  now: () => number = Date.now,
): Promise<T | F> {
  const delay = deadlineAt - now();
  if (delay <= 0) {
    void task.catch(() => {});
    return fallback();
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task, new Promise<F>((resolve) => {
      timer = setTimeout(() => resolve(fallback()), delay).unref();
    })]);
  } finally {
    clearTimeout(timer);
  }
}
