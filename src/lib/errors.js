export const TOOL_ERROR_CODES = new Set([
  'INVALID_PARAM',
  'AUTH_REQUIRED',
  'AUTH_INVALID',
  'URL_NOT_ALLOWED',
  'FILE_FETCH_FAILED',
  'PAYLOAD_TOO_LARGE',
  'QUOTA_EXCEEDED',
  'SERVICE_UNAVAILABLE',
  'UPSTREAM_ERROR',
  'NO_FACE_DETECTED',
  'CONFIG_ERROR',
]);

export class ToolError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ToolError';
    this.code = TOOL_ERROR_CODES.has(code) ? code : 'UPSTREAM_ERROR';
    this.details = details;
  }
}
