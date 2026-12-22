/**
 * Read-only Surge http-response logger for gzip-compressed Apple Entitlement v2
 * JSON array responses. Always passes the response through unchanged ($done({})).
 */

(function () {
  "use strict";

  var LEN_BASE = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
    67, 83, 99, 115, 131, 163, 195, 227, 258
  ];
  var LEN_EXTRA = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5,
    5, 5, 5, 0
  ];
  var DIST_BASE = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
    769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
  ];
  var DIST_EXTRA = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10,
    11, 11, 12, 12, 13, 13
  ];
  var CL_ORDER = [
    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15
  ];

  var OK_STATUSES = { 6000: true, 6100: true, 6302: true };

  var CRC_TABLE = (function () {
    var table = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var c = i;
      for (var k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    var c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function utf8Decode(bytes) {
    var out = "";
    var i = 0;
    while (i < bytes.length) {
      var b0 = bytes[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0) {
        if (i >= bytes.length) throw new Error("Invalid UTF-8 sequence");
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0) {
        if (i + 1 >= bytes.length) throw new Error("Invalid UTF-8 sequence");
        var e1 = bytes[i++];
        var e2 = bytes[i++];
        out += String.fromCharCode(
          ((b0 & 0x0f) << 12) | ((e1 & 0x3f) << 6) | (e2 & 0x3f)
        );
      } else if ((b0 & 0xf8) === 0xf0) {
        if (i + 2 >= bytes.length) throw new Error("Invalid UTF-8 sequence");
        var f1 = bytes[i++];
        var f2 = bytes[i++];
        var f3 = bytes[i++];
        var cp =
          ((b0 & 0x07) << 18) |
          ((f1 & 0x3f) << 12) |
          ((f2 & 0x3f) << 6) |
          (f3 & 0x3f);
        cp -= 0x10000;
        out += String.fromCharCode(
          0xd800 + (cp >> 10),
          0xdc00 + (cp & 0x3ff)
        );
      } else {
        throw new Error("Invalid UTF-8 leading byte");
      }
    }
    return out;
  }

  function readU16LE(bytes, pos) {
    if (pos + 2 > bytes.length) throw new Error("Unexpected EOF reading u16");
    return bytes[pos] | (bytes[pos + 1] << 8);
  }

  function readU32LE(bytes, pos) {
    if (pos + 4 > bytes.length) throw new Error("Unexpected EOF reading u32");
    return (
      (bytes[pos] |
        (bytes[pos + 1] << 8) |
        (bytes[pos + 2] << 16) |
        (bytes[pos + 3] << 24)) >>>
      0
    );
  }

  function BitReader(bytes, startPos) {
    this.bytes = bytes;
    this.pos = startPos;
    this.bitBuf = 0;
    this.bitCount = 0;
  }

  BitReader.prototype.readBits = function (n) {
    while (this.bitCount < n) {
      if (this.pos >= this.bytes.length) {
        throw new Error("Unexpected EOF in DEFLATE stream");
      }
      this.bitBuf |= this.bytes[this.pos++] << this.bitCount;
      this.bitCount += 8;
    }
    var val = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCount -= n;
    return val;
  };

  BitReader.prototype.alignToByte = function () {
    var discard = this.bitCount & 7;
    if (discard > 0) {
      this.bitBuf >>>= discard;
      this.bitCount -= discard;
    }
    while (this.bitCount >= 8) {
      this.pos--;
      this.bitCount -= 8;
    }
    this.bitBuf = 0;
    this.bitCount = 0;
  };

  function buildHuffman(lengths) {
    var maxLen = 0;
    for (var i = 0; i < lengths.length; i++) {
      if (lengths[i] > maxLen) maxLen = lengths[i];
    }
    if (maxLen === 0) return { maxLen: 0, counts: [], symbols: [] };
    var counts = new Array(maxLen + 1);
    var offsets = new Array(maxLen + 1);
    for (var b = 0; b <= maxLen; b++) {
      counts[b] = 0;
      offsets[b] = 0;
    }
    for (var j = 0; j < lengths.length; j++) {
      if (lengths[j] > 0) counts[lengths[j]]++;
    }
    var total = 0;
    for (var len = 1; len <= maxLen; len++) {
      offsets[len] = total;
      total += counts[len];
    }
    var symbols = new Array(total);
    for (var sym = 0; sym < lengths.length; sym++) {
      var l = lengths[sym];
      if (l > 0) symbols[offsets[l]++] = sym;
    }
    return { maxLen: maxLen, counts: counts, symbols: symbols };
  }

  function decodeSymbol(reader, table) {
    var code = 0;
    var first = 0;
    var index = 0;
    for (var len = 1; len <= table.maxLen; len++) {
      code = (code << 1) | reader.readBits(1);
      var count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first = (first + count) << 1;
    }
    throw new Error("Invalid Huffman code in DEFLATE stream");
  }

  var FIXED_LIT_TABLE = (function () {
    var lengths = new Array(288);
    var i;
    for (i = 0; i <= 143; i++) lengths[i] = 8;
    for (i = 144; i <= 255; i++) lengths[i] = 9;
    for (i = 256; i <= 279; i++) lengths[i] = 7;
    for (i = 280; i <= 287; i++) lengths[i] = 8;
    return buildHuffman(lengths);
  })();

  var FIXED_DIST_TABLE = (function () {
    var lengths = new Array(32);
    for (var i = 0; i < 32; i++) lengths[i] = 5;
    return buildHuffman(lengths);
  })();

  function inflateHuffmanBlock(reader, litTable, distTable, out) {
    while (true) {
      var sym = decodeSymbol(reader, litTable);
      if (sym < 256) {
        out.push(sym);
      } else if (sym === 256) {
        break;
      } else {
        var lenIdx = sym - 257;
        var length = LEN_BASE[lenIdx] + reader.readBits(LEN_EXTRA[lenIdx]);
        var distSym = decodeSymbol(reader, distTable);
        var distance =
          DIST_BASE[distSym] + reader.readBits(DIST_EXTRA[distSym]);
        if (distance > out.length) {
          throw new Error("Invalid back-reference distance");
        }
        var start = out.length - distance;
        for (var k = 0; k < length; k++) {
          out.push(out[start + k]);
        }
      }
    }
  }

  function decodeDynamicTables(reader) {
    var hlit = reader.readBits(5) + 257;
    var hdist = reader.readBits(5) + 1;
    var hclen = reader.readBits(4) + 4;
    var clLengths = new Array(19);
    for (var i = 0; i < 19; i++) clLengths[i] = 0;
    for (var j = 0; j < hclen; j++) clLengths[CL_ORDER[j]] = reader.readBits(3);
    var clTable = buildHuffman(clLengths);
    var total = hlit + hdist;
    var lengths = new Array(total);
    var idx = 0;
    while (idx < total) {
      var sym = decodeSymbol(reader, clTable);
      if (sym < 16) {
        lengths[idx++] = sym;
      } else if (sym === 16) {
        var r16 = reader.readBits(2) + 3;
        var prev = lengths[idx - 1];
        for (var a = 0; a < r16 && idx < total; a++) lengths[idx++] = prev;
      } else if (sym === 17) {
        var r17 = reader.readBits(3) + 3;
        for (var b = 0; b < r17 && idx < total; b++) lengths[idx++] = 0;
      } else {
        var r18 = reader.readBits(7) + 11;
        for (var c = 0; c < r18 && idx < total; c++) lengths[idx++] = 0;
      }
    }
    return {
      litTable: buildHuffman(lengths.slice(0, hlit)),
      distTable: buildHuffman(lengths.slice(hlit))
    };
  }

  function gunzip(input) {
    var bytes =
      input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    if (bytes.length < 18 || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 0x08) {
      throw new Error("Invalid GZIP header");
    }
    var flg = bytes[3];
    var pos = 10;
    if (flg & 0x04) pos += 2 + readU16LE(bytes, pos);
    if (flg & 0x08) {
      while (pos < bytes.length && bytes[pos] !== 0) pos++;
      pos++;
    }
    if (flg & 0x10) {
      while (pos < bytes.length && bytes[pos] !== 0) pos++;
      pos++;
    }
    if (flg & 0x02) pos += 2;
    var reader = new BitReader(bytes, pos);
    var out = [];
    var bfinal = 0;
    while (!bfinal) {
      bfinal = reader.readBits(1);
      var btype = reader.readBits(2);
      if (btype === 0) {
        reader.alignToByte();
        var len = readU16LE(bytes, reader.pos);
        var nlen = readU16LE(bytes, reader.pos + 2);
        reader.pos += 4;
        if ((len ^ 0xffff) !== nlen) throw new Error("Invalid stored block");
        for (var i = 0; i < len; i++) out.push(bytes[reader.pos++]);
      } else if (btype === 1) {
        inflateHuffmanBlock(reader, FIXED_LIT_TABLE, FIXED_DIST_TABLE, out);
      } else if (btype === 2) {
        var dyn = decodeDynamicTables(reader);
        inflateHuffmanBlock(reader, dyn.litTable, dyn.distTable, out);
      } else {
        throw new Error("Reserved DEFLATE block type");
      }
    }
    reader.alignToByte();
    var result = new Uint8Array(out);
    var expectedCrc = readU32LE(bytes, reader.pos);
    var expectedSize = readU32LE(bytes, reader.pos + 4);
    if (crc32(result) !== expectedCrc || (result.length >>> 0) !== expectedSize) {
      throw new Error("GZIP integrity check failed");
    }
    return result;
  }

  function safeDecodeURIComponent(str) {
    try {
      return decodeURIComponent(str.replace(/\+/g, " "));
    } catch (_) {
      return str;
    }
  }

  function parseHostArg(argStr) {
    if (typeof argStr !== "string" || !argStr.trim()) {
      return "ios.es.2degreesmobile.co.nz";
    }
    var parts = argStr.split("&");
    for (var i = 0; i < parts.length; i++) {
      var eq = parts[i].indexOf("=");
      if (eq === -1) continue;
      var k = safeDecodeURIComponent(parts[i].slice(0, eq)).trim();
      var v = safeDecodeURIComponent(parts[i].slice(eq + 1)).trim();
      if (k === "host" && v) return v;
    }
    return "ios.es.2degreesmobile.co.nz";
  }

  function extractHostname(url) {
    if (typeof url !== "string") return "";
    var match = url.match(/^https?:\/\/([^/:?#]+)/i);
    return match ? match[1].toLowerCase() : "";
  }

  function maskToken(token) {
    if (typeof token !== "string" || token.length <= 12) return "***";
    return token.slice(0, 12) + "...";
  }

  function processResponse(request, response, argStr, env) {
    var logger = env && env.log ? env.log : function () {};
    var notify = env && env.notify ? env.notify : function () {};
    var writeStore = env && env.writeStore ? env.writeStore : function () {};

    var expectedHost = parseHostArg(argStr).toLowerCase();
    var reqHost = extractHostname((request && request.url) || "");
    if (expectedHost && reqHost !== expectedHost) return {};

    var body = response && response.body;
    if (body === undefined || body === null) return {};

    var text = "";
    try {
      if (body instanceof Uint8Array || ArrayBuffer.isView(body)) {
        var view =
          body instanceof Uint8Array
            ? body
            : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
        text =
          view.length >= 2 && view[0] === 0x1f && view[1] === 0x8b
            ? utf8Decode(gunzip(view))
            : utf8Decode(view);
      } else if (body instanceof ArrayBuffer) {
        var ab = new Uint8Array(body);
        text =
          ab.length >= 2 && ab[0] === 0x1f && ab[1] === 0x8b
            ? utf8Decode(gunzip(ab))
            : utf8Decode(ab);
      } else if (typeof body === "string") {
        text = body;
      } else {
        return {};
      }
    } catch (err) {
      logger("[entitlement-response] decode failed: " + err.message);
      return {};
    }

    var items;
    try {
      items = JSON.parse(text);
    } catch (err) {
      logger("[entitlement-response] JSON parse failed: " + err.message);
      return {};
    }

    if (!Array.isArray(items)) return {};

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item || typeof item !== "object") continue;

      var status = item.status;
      var responseId = item["response-id"];

      if (typeof status === "number" && !OK_STATUSES[status]) {
        var errMsg =
          "response-id=" + responseId + " status=" + status + " host=" + reqHost;
        logger("[entitlement-response] non-success status: " + errMsg);
        notify("Entitlement Error", "status " + status, errMsg);
      }

      if (item["transfer-token"]) {
        logger(
          "[entitlement-response] transfer-token issued: " +
            maskToken(item["transfer-token"]) +
            " exp=" +
            (item["expiration-time"] || "unknown")
        );
      }

      if (item["alt-smdp-fqdn"] || Array.isArray(item["iccid-profile"])) {
        var smdp = item["alt-smdp-fqdn"] || "";
        var profiles = Array.isArray(item["iccid-profile"])
          ? item["iccid-profile"]
          : [];
        var first = profiles[0] || {};
        var lpaCode = smdp ? "LPA:1$" + smdp + "$" : "";
        var details = [
          "status=" + status,
          first.iccid ? "iccid=" + first.iccid : "",
          first["profile-released"] !== undefined
            ? "released=" + first["profile-released"]
            : "",
          item["use-ds"] !== undefined ? "use-ds=" + item["use-ds"] : "",
          lpaCode ? "code=" + lpaCode : ""
        ]
          .filter(Boolean)
          .join(" ");

        logger("[entitlement-response] profile result: " + details);
        if (lpaCode) {
          writeStore("entitlement_last_lpa_code", lpaCode);
        }
        writeStore(
          "entitlement_last_profile_json",
          JSON.stringify({
            lpa_code: lpaCode || null,
            alt_smdp_fqdn: smdp || null,
            iccid: first.iccid || null,
            use_ds: item["use-ds"] !== undefined ? item["use-ds"] : null,
            profile_released:
              first["profile-released"] !== undefined
                ? first["profile-released"]
                : null,
            status: status !== undefined ? status : null,
            host: reqHost,
            updated_at: new Date().toISOString()
          })
        );
        var notifyOptions = lpaCode
          ? { action: "clipboard", text: lpaCode }
          : undefined;
        notify(
          "Entitlement Profile Result",
          lpaCode || smdp || "status " + status,
          details,
          notifyOptions
        );
      }
    }

    return {};
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { processResponse: processResponse };
  }

  if (typeof $response !== "undefined" && typeof $done === "function") {
    var env = {
      log: function (msg) {
        if (typeof console !== "undefined" && console.log) console.log(msg);
      },
      notify: function (title, subtitle, body, options) {
        if (
          typeof $notification !== "undefined" &&
          typeof $notification.post === "function"
        ) {
          if (options !== undefined) {
            $notification.post(title, subtitle, body, options);
          } else {
            $notification.post(title, subtitle, body);
          }
        }
      },
      writeStore: function (key, value) {
        if (
          typeof $persistentStore !== "undefined" &&
          typeof $persistentStore.write === "function"
        ) {
          $persistentStore.write(String(value), key);
        }
      }
    };
    processResponse(
      typeof $request !== "undefined" ? $request : {},
      $response,
      typeof $argument === "string" ? $argument : "",
      env
    );
    $done({});
  }
})();
