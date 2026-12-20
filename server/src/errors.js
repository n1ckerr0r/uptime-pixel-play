// Ошибка, которая превращается в JSON-ответ {error} с нужным кодом.
export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message сообщение для пользователя (по-русски)
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
