/** Business-rule failure; surfaces as HTTP 422 `{ error: code, details }` (see errors.ts). Decorator-free so tsx scripts can import it. */
export class DomainError extends Error {
  constructor(
    public code: string,
    public details?: unknown,
  ) {
    super(code);
    this.name = "DomainError";
  }
}
