/** An error in S3's terms (code and HTTP status), sent as an S3 XML error document. */
export class S3ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
