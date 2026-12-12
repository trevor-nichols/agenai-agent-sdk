// The Rust http crate accepts ASCII field-name tokens and rejects C0 controls except HTAB in values.
const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const INVALID_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]/u;

export const codexHttpHeaderName = (name: string) => HTTP_HEADER_NAME.test(name);
export const codexHttpHeaderValue = (value: string) => !INVALID_HEADER_VALUE.test(value);
