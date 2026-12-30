export class ApiError extends Error {
  constructor(status, message, param = null, code = 'invalid_value', type = 'invalid_request_error') {
    super(message);
    this.status = status;
    this.detail = { message, type, param, code };
  }
}

export function invalid(param, message, code) {
  throw new ApiError(400, message, param, code);
}
