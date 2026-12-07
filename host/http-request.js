(function (Buffer, STATUS_CODES, server) {
  "use strict";
  return function request(method, httpVersion, parsed, send, persistent = false) {
    const url = parsed[0];
    const headers = Object.create(null);
    for (let i = 1; i < parsed.length; i += 2) {
      const name = parsed[i].toLowerCase(), value = parsed[i + 1].trim();
      headers[name] = headers[name] === undefined ? value : headers[name] + ', ' + value;
    }
    const fields = Object.create(null);
    let committedStatus;
    const response = {
      statusCode: 200, headersSent: false, writableEnded: false,
      writeHead(status, headers = {}) {
        if (this.headersSent) throw Error('Response headers already written');
        if (!Number.isInteger(status) || status < 200 || status > 999) throw RangeError('Invalid HTTP status');
        for (const [key, value] of Object.entries(headers)) {
          if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(key)) throw TypeError('Invalid HTTP header name');
          const text = String(value);
          if (/[^\t\x20-\x7e\x80-\xff]/.test(text)) throw TypeError('Invalid HTTP header value');
          const name = key.toLowerCase();
          if (name === 'transfer-encoding') throw Error('Transfer-Encoding is unsupported');
          fields[name] = text;
        }
        committedStatus = this.statusCode = status;
        this.headersSent = true;
        return this;
      },
      end(data = '') {
        if (this.writableEnded) return this;
        if (!this.headersSent) this.writeHead(this.statusCode);
        const body = Buffer.from(data);
        const noContent = committedStatus === 204 || committedStatus === 304;
        if (noContent) delete fields['content-length'];
        else if (method !== 'HEAD' || fields['content-length'] === undefined)
          fields['content-length'] = String(body.length);
        const reuse = persistent && !(fields.connection && /(?:^|,)\s*close\s*(?:,|$)/i.test(fields.connection));
        fields.connection = reuse ? 'keep-alive' : 'close';
        let head = 'HTTP/1.1 ' + committedStatus + ' ' + (STATUS_CODES[committedStatus] || 'unknown') + '\r\n';
        for (const [key, value] of Object.entries(fields)) head += key + ': ' + value + '\r\n';
        const prefix = Buffer.from(head + '\r\n', 'latin1');
        const bytes = method === 'HEAD' || noContent ? prefix : Buffer.concat([prefix, body]);
        this.writableEnded = true;
        send(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), reuse);
        return this;
      },
    };
    server.emit('request', {method, url, headers, httpVersion}, response);
  };
})
