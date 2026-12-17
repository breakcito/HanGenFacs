'use strict';

class SunatError extends Error {
  /**
   * @param {'captcha_required'|'invalid_credentials'|'not_found'|'gre_wizard_unavailable'|'sunat_unavailable'} code
   * @param {string} message
   * @param {unknown} [details]
   */
  constructor(code, message, details = null) {
    super(message);
    this.name = 'SunatError';
    this.code = code;
    this.details = details;
  }
}

module.exports = { SunatError };
