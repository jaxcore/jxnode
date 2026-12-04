// Diagnostic formatting for node:util.
(() => {
  const customInspect = Symbol.for('nodejs.util.inspect.custom');
  const defaults = {depth: 2, colors: false, showHidden: false, customInspect: true, maxArrayLength: 100};
  const styles = {
    number: [33, 39], string: [32, 39], symbol: [32, 39],
    undefined: [90, 39], null: [1, 22], special: [36, 39],
  };
  const numberText = value => Object.is(value, -0) ? '-0' : String(value);

  function quoted(text) {
    let quote = "'";
    if (text.includes("'") && !text.includes('"')) quote = '"';
    const escapes = {'\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t',
                     '\b': '\\b', '\f': '\\f', '\v': '\\v'};
    const escaped = text.replace(/[\\\x00-\x1f\x7f-\x9f]/g, char =>
      escapes[char] ?? ('\\x' + char.charCodeAt(0).toString(16).padStart(2, '0')));
    return quote + escaped.replaceAll(quote, '\\' + quote) + quote;
  }

  function inspect(value, options, legacyDepth, legacyColors) {
    const overrides = typeof options === 'boolean' ?
      {showHidden: options, depth: legacyDepth ?? defaults.depth, colors: legacyColors ?? false} : options;
    const config = {...defaults, ...overrides};
    const active = new Map();
    let nextReference = 1;
    const style = (text, group) => {
      const pair = styles[group];
      return config.colors && pair ? '\x1b[' + pair[0] + 'm' + text + '\x1b[' + pair[1] + 'm' : text;
    };
    const capped = (count, max) => max == null ? count : Math.min(count, Math.max(0, Math.trunc(max)));
    const fieldName = key => typeof key === 'symbol' ? '[' + style(String(key), 'symbol') + ']' :
      /^[$A-Za-z_][$\w]*$/.test(key) ? key : style(quoted(key), 'string');
    const fieldsText = (open, fields, close) => open + (fields.length ? ' ' + fields.join(', ') + ' ' : '') + close;

    function property(object, key, depth) {
      const descriptor = Object.getOwnPropertyDescriptor(object, key);
      if (!descriptor) return null;
      const name = !descriptor.enumerable && typeof key === 'string' ?
        '[' + key + ']' : fieldName(key);
      const text = 'value' in descriptor ? render(descriptor.value, depth) :
        style(descriptor.get ? (descriptor.set ? '[Getter/Setter]' : '[Getter]') : '[Setter]', 'special');
      return name + ': ' + text;
    }
    function properties(object, depth, omit = () => false) {
      let keys = Reflect.ownKeys(object).filter(key =>
        !omit(key) && (config.showHidden || Object.prototype.propertyIsEnumerable.call(object, key)));
      if (config.sorted) keys.sort((a, b) => String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);
      return keys.map(key => property(object, key, depth)).filter(field => field !== null);
    }
    function render(item, depth) {
      if (item === null) return style('null', 'null');
      switch (typeof item) {
        case 'string': return style(quoted(item), 'string');
        case 'number': return style(numberText(item), 'number');
        case 'boolean': return style(String(item), 'number');
        case 'bigint': return style(String(item) + 'n', 'number');
        case 'symbol': return style(String(item), 'symbol');
        case 'undefined': return style('undefined', 'undefined');
      }
      const parent = active.get(item);
      if (parent) {
        if (!parent.reference) parent.reference = nextReference++;
        return style('[Circular *' + parent.reference + ']', 'special');
      }
      const marker = {};
      active.set(item, marker);
      let text;
      try {
        if (config.customInspect && typeof item[customInspect] === 'function') {
          const custom = item[customInspect](depth, {...config, stylize: style}, inspect);
          if (custom !== item) text = typeof custom === 'string' ? custom : render(custom, depth);
        }
        if (text === undefined) text = describe(item, depth);
      } finally {
        active.delete(item);
      }
      return (marker.reference ? style('<ref *' + marker.reference + '> ', 'special') : '') + text;
    }
    function describe(item, depth) {
      if (typeof item === 'function')
        return style(item.name ? '[Function: ' + item.name + ']' : '[Function (anonymous)]', 'special');
      if (item instanceof RegExp) return String(item);
      if (item instanceof Date) return Number.isNaN(item.getTime()) ? 'Invalid Date' : item.toISOString();
      if (item instanceof Error) {
        const message = String(item);
        const stack = item.stack;
        if (typeof stack !== 'string' || !stack) return message;
        if (stack.startsWith(message)) return stack;
        return message + '\n' + stack;
      }
      const array = Array.isArray(item);
      const map = item instanceof Map;
      const set = item instanceof Set;
      if (depth < 0) return style(array ? '[Array]' : map ? '[Map]' : set ? '[Set]' : '[Object]', 'special');
      if (array) {
        const fields = [];
        const count = capped(item.length, config.maxArrayLength);
        for (let i = 0; i < count; i++) {
          const descriptor = Object.getOwnPropertyDescriptor(item, i);
          fields.push(descriptor && 'value' in descriptor ? render(descriptor.value, depth - 1) :
                      descriptor ? style('[Getter]', 'special') : '<empty>');
        }
        if (count < item.length) fields.push('... ' + (item.length - count) + ' more items');
        fields.push(...properties(item, depth - 1, key => typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && Number(key) < item.length));
        return fieldsText('[', fields, ']');
      }
      if (map || set) {
        const fields = [];
        const count = capped(item.size, config.maxArrayLength);
        for (const entry of item) {
          if (fields.length === count) break;
          fields.push(map ? render(entry[0], depth - 1) + ' => ' + render(entry[1], depth - 1) :
                      render(entry, depth - 1));
        }
        if (count < item.size) fields.push('... ' + (item.size - count) + ' more items');
        return fieldsText((map ? 'Map(' : 'Set(') + item.size + ') {', fields, '}');
      }
      const proto = Object.getPrototypeOf(item);
      return fieldsText(proto === null ? '[Object: null prototype] {' : '{', properties(item, depth - 1), '}');
    }
    return render(value, config.depth === null ? Infinity : config.depth);
  }
  inspect.custom = customInspect;
  inspect.defaultOptions = defaults;

  function formatWithOptions(options, ...args) {
    if (options === null || typeof options !== 'object')
      throw Object.assign(new TypeError('The "inspectOptions" argument must be an object'),
                          {code: 'ERR_INVALID_ARG_TYPE'});
    const formatValue = value => typeof value === 'string' ? value : inspect(value, options);
    if (typeof args[0] !== 'string') return args.map(formatValue).join(' ');
    if (args.length === 1) return args[0];
    let next = 1;
    const output = args[0].replace(/%[sdifjoOc%]/g, token => {
      if (token === '%%') return '%';
      if (next >= args.length) return token;
      const value = args[next++];
      switch (token) {
        case '%s':
          if (typeof value === 'bigint') return String(value) + 'n';
          if (value && typeof value === 'object')
            return typeof value.toString === 'function' &&
              ![Object.prototype.toString, Array.prototype.toString, Date.prototype.toString].includes(value.toString) ?
              String(value) : inspect(value, {...options, depth: 0, colors: false});
          return typeof value === 'function' ? inspect(value, options) : String(value);
        case '%d': return typeof value === 'bigint' ? String(value) + 'n' :
          typeof value === 'symbol' ? 'NaN' : numberText(Number(value));
        case '%i': return typeof value === 'bigint' ? String(value) + 'n' :
          typeof value === 'symbol' ? 'NaN' : numberText(parseInt(value));
        case '%f': return typeof value === 'symbol' ? 'NaN' : numberText(parseFloat(value));
        case '%j':
          try { return String(JSON.stringify(value)); }
          catch (error) {
            if (error instanceof TypeError && error.message === 'circular reference') return '[Circular]';
            throw error;
          }
        case '%o': return inspect(value, {...options, showHidden: true, depth: 4});
        case '%O': return inspect(value, options);
        default: return '';
      }
    });
    return next < args.length ? output + ' ' + args.slice(next).map(formatValue).join(' ') : output;
  }

  const format = (...args) => formatWithOptions({}, ...args);

  const textStyles = Object.assign(Object.create(null), {
    reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24],
    blink: [5, 25], inverse: [7, 27], hidden: [8, 28], strikethrough: [9, 29],
    doubleunderline: [21, 24], framed: [51, 54], overlined: [53, 55],
  });
  for (const [index, color] of ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'].entries()) {
    const foreground = color.toLowerCase();
    textStyles[foreground] = [30 + index, 39];
    textStyles[foreground + 'Bright'] = [90 + index, 39];
    textStyles['bg' + color] = [40 + index, 49];
    textStyles['bg' + color + 'Bright'] = [100 + index, 49];
  }
  for (const [alias, style] of Object.entries({
    gray: 'blackBright', grey: 'blackBright', bgGray: 'bgBlackBright', bgGrey: 'bgBlackBright',
    faint: 'dim', crossedout: 'strikethrough', strikeThrough: 'strikethrough',
    crossedOut: 'strikethrough', conceal: 'hidden', swapColors: 'inverse',
    swapcolors: 'inverse', doubleUnderline: 'doubleunderline',
  })) textStyles[alias] = textStyles[style];

  function styleText(format, text, { validateStream = true, stream = process.stdout } = {}) {
    for (const [name, value, type] of [
      ['text', text, 'string'], ['options.validateStream', validateStream, 'boolean'],
    ]) {
      if (typeof value !== type) {
        throw Object.assign(new TypeError(`The "${name}" argument must be a ${type}`),
          { code: 'ERR_INVALID_ARG_TYPE' });
      }
    }
    const pairs = [];
    for (const style of Array.isArray(format) ? format : [format]) {
      if (style === 'none') continue;
      if (typeof style !== 'string' || !textStyles[style]) {
        throw Object.assign(new TypeError(`Invalid text style: ${String(style)}`),
          { code: 'ERR_INVALID_ARG_VALUE' });
      }
      pairs.push(textStyles[style]);
    }
    if (validateStream) {
      const { FORCE_COLOR, NO_COLOR, NODE_DISABLE_COLORS, TERM } = process.env;
      const force = ['', 'true', '1', '2', '3'].includes(FORCE_COLOR);
      const disable = ['false', '0'].includes(FORCE_COLOR);
      if (!force && (disable || NO_COLOR || NODE_DISABLE_COLORS || TERM === 'dumb' ||
          !stream?.isTTY || (typeof stream.getColorDepth === 'function' && stream.getColorDepth() <= 2))) {
        return text;
      }
    }
    const ansi = code => `\x1b[${code}m`;
    let prefix = '';
    let suffix = '';
    for (const [open, close] of pairs) {
      const start = ansi(open);
      const end = ansi(close);
      prefix += start;
      suffix = end + suffix;
      text = text.replaceAll(end, (match, offset, source) => {
        if (offset + match.length === source.length) return match;
        return close === 22 ? match + start : start;
      });
    }
    return prefix + text + suffix;
  }

  return {format, formatWithOptions, inspect, styleText};
})()
