// The API returns at most 1,000 rows for one question (max_rows) and doesn't
// say that it stopped there. Ask page by page until a page isn't full.
export const PAGE = 1000;

type Answer<T> = { data: T[] | null; error: { message: string } | null };

export async function allRows<T>(ask: (from: number, to: number) => PromiseLike<Answer<T>>, page = PAGE): Promise<T[]> {
  const rows: T[] = [];
  for (;;) {
    const { data, error } = await ask(rows.length, rows.length + page - 1);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) return rows;
    rows.push(...data);
    if (data.length < page) return rows;
  }
}
