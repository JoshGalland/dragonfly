/** Every API error says what went wrong and how to fix the call. */
export class DfError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public hint?: string,
    public field?: string,
    public details?: unknown,
  ) {
    super(message);
  }
  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint ? { hint: this.hint } : {}),
        ...(this.field ? { field: this.field } : {}),
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export const notFound = (what: string, ref: string, hint?: string) =>
  new DfError(404, 'NOT_FOUND', `${what} '${ref}' not found`, hint ?? `Check the ${what.toLowerCase()} reference, or that you have access to its project.`);

export const forbidden = (message: string, hint?: string) => new DfError(403, 'FORBIDDEN', message, hint);

export const invalid = (field: string, message: string, hint?: string) => new DfError(400, 'INVALID_INPUT', message, hint, field);

export const conflict = (code: string, message: string, hint?: string, details?: unknown) =>
  new DfError(409, code, message, hint, undefined, details);
