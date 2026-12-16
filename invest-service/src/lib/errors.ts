/** An error whose message the member or admin may read (French), with an HTTP status and a code. */
export class AppError extends Error {
    constructor(message: string, public statusCode = 400, public code?: string, public details?: Record<string, unknown>) {
        super(message);
    }
}
