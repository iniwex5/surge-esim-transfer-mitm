/**
 * Zero-dependency pure JS helper and Surge http-request scaffold for
 * gzip-compressed Apple Entitlement v2 JSON array payloads.
 *
 * Compatible with Surge JavaScriptCore (binary-body-mode=true) and Node.js.
 * Default behavior is read-only observation; custom payload mapping can be
 * plugged in through the `customMapper` hook when testing locally.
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

  function utf8Encode(str) {
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        var next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          var cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          out.push(
            0xf0 | (cp >> 18),
            0x80 | ((cp >> 12) & 0x3f),
            0x80 | ((cp >> 6) & 0x3f),
            0x80 | (cp & 0x3f)
          );
          i++;
        } else {
          out.push(0xef, 0xbf, 0xbd);
        }
      } else {
        out.push(
          0xe0 | (code >> 12),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      }
    }
    return new Uint8Array(out);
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
        var b1 = bytes[i++];
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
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
    if (maxLen === 0) {
      return { maxLen: 0, counts: [], symbols: [] };
    }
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
      if (l > 0) {
        symbols[offsets[l]++] = sym;
      }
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
        if (lenIdx < 0 || lenIdx >= LEN_BASE.length) {
          throw new Error("Invalid length symbol in DEFLATE stream");
        }
        var length = LEN_BASE[lenIdx] + reader.readBits(LEN_EXTRA[lenIdx]);
        var distSym = decodeSymbol(reader, distTable);
        if (distSym >= DIST_BASE.length) {
          throw new Error("Invalid distance symbol in DEFLATE stream");
        }
        var distance =
          DIST_BASE[distSym] + reader.readBits(DIST_EXTRA[distSym]);
        if (distance > out.length) {
          throw new Error("Invalid back-reference distance in DEFLATE stream");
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
    for (var j = 0; j < hclen; j++) {
      clLengths[CL_ORDER[j]] = reader.readBits(3);
    }
    var clTable = buildHuffman(clLengths);

    var total = hlit + hdist;
    var lengths = new Array(total);
    var idx = 0;
    while (idx < total) {
      var sym = decodeSymbol(reader, clTable);
      if (sym < 16) {
        lengths[idx++] = sym;
      } else if (sym === 16) {
        if (idx === 0) throw new Error("Invalid repeat code 16");
        var repeat16 = reader.readBits(2) + 3;
        var prev = lengths[idx - 1];
        for (var r1 = 0; r1 < repeat16 && idx < total; r1++) {
          lengths[idx++] = prev;
        }
      } else if (sym === 17) {
        var repeat17 = reader.readBits(3) + 3;
        for (var r2 = 0; r2 < repeat17 && idx < total; r2++) {
          lengths[idx++] = 0;
        }
      } else if (sym === 18) {
        var repeat18 = reader.readBits(7) + 11;
        for (var r3 = 0; r3 < repeat18 && idx < total; r3++) {
          lengths[idx++] = 0;
        }
      } else {
        throw new Error("Invalid code-length symbol");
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
    if (bytes.length < 18) {
      throw new Error("GZIP input too short");
    }
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 0x08) {
      throw new Error("Invalid GZIP header");
    }

    var flg = bytes[3];
    var pos = 10;

    if (flg & 0x04) {
      var xlen = readU16LE(bytes, pos);
      pos += 2 + xlen;
    }
    if (flg & 0x08) {
      while (pos < bytes.length && bytes[pos] !== 0) pos++;
      pos++;
    }
    if (flg & 0x10) {
      while (pos < bytes.length && bytes[pos] !== 0) pos++;
      pos++;
    }
    if (flg & 0x02) {
      pos += 2;
    }
    if (pos >= bytes.length) {
      throw new Error("Truncated GZIP header");
    }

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
        if ((len ^ 0xffff) !== nlen) {
          throw new Error("Invalid stored block LEN/NLEN in DEFLATE stream");
        }
        if (reader.pos + len > bytes.length) {
          throw new Error("Truncated stored block in DEFLATE stream");
        }
        for (var i = 0; i < len; i++) {
          out.push(bytes[reader.pos++]);
        }
      } else if (btype === 1) {
        inflateHuffmanBlock(reader, FIXED_LIT_TABLE, FIXED_DIST_TABLE, out);
      } else if (btype === 2) {
        var dyn = decodeDynamicTables(reader);
        inflateHuffmanBlock(reader, dyn.litTable, dyn.distTable, out);
      } else {
        throw new Error("Reserved DEFLATE block type 3");
      }
    }

    reader.alignToByte();
    var trailerPos = reader.pos;
    if (trailerPos + 8 > bytes.length) {
      throw new Error("Truncated GZIP trailer");
    }

    var result = new Uint8Array(out);
    var expectedCrc = readU32LE(bytes, trailerPos);
    var expectedSize = readU32LE(bytes, trailerPos + 4);
    var actualCrc = crc32(result);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        "GZIP CRC32 mismatch: expected " +
          expectedCrc.toString(16) +
          ", got " +
          actualCrc.toString(16)
      );
    }
    if ((result.length >>> 0) !== expectedSize) {
      throw new Error(
        "GZIP ISIZE mismatch: expected " +
          expectedSize +
          ", got " +
          (result.length >>> 0)
      );
    }
    return result;
  }

  function gzip(input) {
    var src = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
    var maxBlock = 65535;
    var numBlocks = src.length === 0 ? 1 : Math.ceil(src.length / maxBlock);
    var out = new Uint8Array(10 + numBlocks * 5 + src.length + 8);

    out[0] = 0x1f;
    out[1] = 0x8b;
    out[2] = 0x08;
    out[3] = 0x00;
    out[4] = 0x00;
    out[5] = 0x00;
    out[6] = 0x00;
    out[7] = 0x00;
    out[8] = 0x00;
    out[9] = 0x03;

    var pos = 10;
    var offset = 0;
    for (var b = 0; b < numBlocks; b++) {
      var remaining = src.length - offset;
      var len = remaining > maxBlock ? maxBlock : remaining;
      var nlen = len ^ 0xffff;
      var isLast = b === numBlocks - 1 ? 1 : 0;

      out[pos++] = isLast;
      out[pos++] = len & 0xff;
      out[pos++] = (len >>> 8) & 0xff;
      out[pos++] = nlen & 0xff;
      out[pos++] = (nlen >>> 8) & 0xff;

      if (len > 0) {
        out.set(src.subarray(offset, offset + len), pos);
        pos += len;
        offset += len;
      }
    }

    var crc = crc32(src);
    var size = src.length >>> 0;
    out[pos++] = crc & 0xff;
    out[pos++] = (crc >>> 8) & 0xff;
    out[pos++] = (crc >>> 16) & 0xff;
    out[pos++] = (crc >>> 24) & 0xff;
    out[pos++] = size & 0xff;
    out[pos++] = (size >>> 8) & 0xff;
    out[pos++] = (size >>> 16) & 0xff;
    out[pos++] = (size >>> 24) & 0xff;

    return out;
  }

  function mod97(digits) {
    var rem = 0;
    for (var i = 0; i < digits.length; i++) {
      rem = (rem * 10 + (digits.charCodeAt(i) - 48)) % 97;
    }
    return rem;
  }

  function isValidEid(eid) {
    if (typeof eid !== "string") return false;
    var clean = eid.replace(/\s+/g, "");
    return /^\d{32}$/.test(clean) && mod97(clean) === 1;
  }

  function isValidImei(imei) {
    if (typeof imei !== "string") return false;
    var clean = imei.replace(/\s+/g, "");
    if (!/^\d{15}$/.test(clean)) return false;
    var sum = 0;
    for (var i = 0; i < 15; i++) {
      var d = clean.charCodeAt(i) - 48;
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return sum % 10 === 0;
  }

  function parseBool(value, fallback) {
    if (value === undefined || value === null || value === "") return fallback;
    var lower = String(value).trim().toLowerCase();
    if (lower === "false" || lower === "0" || lower === "no") return false;
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    return fallback;
  }

  function safeDecodeURIComponent(str) {
    try {
      return decodeURIComponent(str.replace(/\+/g, " "));
    } catch (_) {
      return str;
    }
  }

  function normalizeOptionalArg(value) {
    var clean = String(value || "").replace(/\s+/g, "");
    var lower = clean.toLowerCase();
    if (!clean || lower === "none" || lower === "null" || clean === "-") {
      return "";
    }
    return clean;
  }

  function parseArgs(argStr) {
    var raw = {};
    if (typeof argStr === "string" && argStr.trim().length > 0) {
      var parts = argStr.split("&");
      for (var i = 0; i < parts.length; i++) {
        var pair = parts[i];
        if (!pair) continue;
        var eq = pair.indexOf("=");
        var key = eq === -1 ? pair : pair.slice(0, eq);
        var val = eq === -1 ? "" : pair.slice(eq + 1);
        key = safeDecodeURIComponent(key).trim();
        val = safeDecodeURIComponent(val).trim();
        if (key) raw[key] = val;
      }
    }
    return {
      host: raw.host || "ios.es.2degreesmobile.co.nz",
      dry_run: parseBool(raw.dry_run, true),
      rewrite_step3: parseBool(raw.rewrite_step3, true),
      target_eid: normalizeOptionalArg(raw.target_eid),
      target_imei: normalizeOptionalArg(raw.target_imei),
      raw: raw
    };
  }

  function extractHostname(url) {
    if (typeof url !== "string") return "";
    var match = url.match(/^https?:\/\/([^/:?#]+)/i);
    return match ? match[1].toLowerCase() : "";
  }

  function isGzipBytes(bytes) {
    return (
      bytes &&
      bytes.length >= 2 &&
      bytes[0] === 0x1f &&
      bytes[1] === 0x8b
    );
  }

  function toUint8Array(body) {
    if (body instanceof Uint8Array) return body;
    if (ArrayBuffer.isView(body)) {
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    }
    if (body instanceof ArrayBuffer) {
      return new Uint8Array(body);
    }
    return null;
  }

  function updateContentLengthHeader(headers, byteLength) {
    var next = {};
    var matchedKey = null;
    if (headers && typeof headers === "object") {
      var keys = Object.keys(headers);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.toLowerCase() === "content-length") {
          matchedKey = k;
        } else {
          next[k] = headers[k];
        }
      }
    }
    next[matchedKey || "content-length"] = String(byteLength);
    return next;
  }

  function detectStep(actions) {
    var authAction = null;
    var hasPostChallenge = false;
    var hasTransferAuth = false;
    var hasTransferSim = false;
    var actionNames = [];

    for (var i = 0; i < actions.length; i++) {
      var item = actions[i];
      if (!item || typeof item !== "object") continue;
      var name = item["action-name"];
      if (name) actionNames.push(name);
      if (name === "getAuthentication") authAction = item;
      if (name === "postChallenge") hasPostChallenge = true;
      if (name === "transferAuthorization" && item["target-device"]) {
        hasTransferAuth = true;
      }
      if (name === "transferSIMService" && item["target-device"]) {
        hasTransferSim = true;
      }
    }

    var isTokenAuth = !!(
      authAction &&
      authAction["auth-type"] === "token" &&
      authAction["transfer-token"]
    );

    var step = "observe";
    if (hasPostChallenge) {
      step = "protected-post-challenge";
    } else if (hasTransferSim && isTokenAuth) {
      step = "step7-transfer-sim";
    } else if (hasTransferAuth && isTokenAuth) {
      step = "step6-transfer-auth";
    } else if (hasTransferAuth && !isTokenAuth) {
      step = "step3-precheck-auth";
    }

    return {
      step: step,
      actionNames: actionNames,
      hasPostChallenge: hasPostChallenge
    };
  }

  function defaultMapper() {
    return { changed: false };
  }

  function processRequest(request, argStr, env, customMapper) {
    var logger = env && env.log ? env.log : function () {};
    var notify = env && env.notify ? env.notify : function () {};
    var cfg = parseArgs(argStr);

    if (!request || typeof request !== "object") return {};
    var method = String(request.method || "").toUpperCase();
    if (method !== "POST") return {};

    var reqHost = extractHostname(request.url || "");
    if (cfg.host && reqHost !== cfg.host.toLowerCase()) return {};

    var body = request.body;
    if (body === undefined || body === null) return {};

    var wasGzipped = false;
    var jsonText = "";
    try {
      var view = toUint8Array(body);
      if (view !== null) {
        if (isGzipBytes(view)) {
          wasGzipped = true;
          jsonText = utf8Decode(gunzip(view));
        } else {
          jsonText = utf8Decode(view);
        }
      } else if (typeof body === "string") {
        jsonText = body;
      } else {
        return {};
      }
    } catch (err) {
      logger("[entitlement-debug] decode failed: " + err.message);
      return {};
    }

    var actions;
    try {
      actions = JSON.parse(jsonText);
    } catch (err) {
      logger("[entitlement-debug] JSON parse failed: " + err.message);
      return {};
    }

    if (!Array.isArray(actions)) {
      logger("[entitlement-debug] payload is not a JSON array; pass-through");
      return {};
    }

    if (cfg.target_eid && !isValidEid(cfg.target_eid)) {
      logger("[entitlement-debug] warning: target_eid failed ISO 7064 mod 97 check");
    }
    if (cfg.target_imei && !isValidImei(cfg.target_imei)) {
      logger("[entitlement-debug] warning: target_imei failed Luhn check");
    }

    var info = detectStep(actions);
    logger(
      "[entitlement-debug] " +
        info.step +
        " host=" +
        reqHost +
        " gzip=" +
        wasGzipped +
        " actions=" +
        info.actionNames.join(",")
    );

    if (info.hasPostChallenge) {
      return {};
    }

    var mapper = typeof customMapper === "function" ? customMapper : defaultMapper;
    var mapped = mapper(actions, cfg, {
      step: info.step,
      actionNames: info.actionNames,
      wasGzipped: wasGzipped,
      host: reqHost,
      url: request.url || "",
      hasPostChallenge: info.hasPostChallenge
    });

    if (!mapped || !mapped.changed) {
      return {};
    }

    if (cfg.dry_run) {
      logger(
        "[entitlement-debug] [DRY-RUN] skipped update on " +
          info.step +
          (mapped.note ? " (" + mapped.note + ")" : "")
      );
      if (info.step === "step7-transfer-sim") {
        notify(
          "Entitlement Debug (Dry-Run)",
          info.step,
          "Detected transferSIMService; request passed through unchanged."
        );
      }
      return {};
    }

    var nextActions = mapped.actions !== undefined ? mapped.actions : actions;
    var outJsonBytes = utf8Encode(JSON.stringify(nextActions));
    var outBody = wasGzipped ? gzip(outJsonBytes) : outJsonBytes;
    var nextHeaders = updateContentLengthHeader(request.headers, outBody.length);

    logger(
      "[entitlement-debug] updated " +
        info.step +
        " bytes=" +
        outBody.length +
        " gzip=" +
        wasGzipped +
        (mapped.note ? " (" + mapped.note + ")" : "")
    );
    return {
      headers: nextHeaders,
      body: outBody
    };
  }

  var api = {
    processRequest: processRequest,
    gunzip: gunzip,
    gzip: gzip,
    crc32: crc32,
    utf8Encode: utf8Encode,
    utf8Decode: utf8Decode,
    isValidEid: isValidEid,
    isValidImei: isValidImei,
    parseArgs: parseArgs,
    extractHostname: extractHostname,
    updateContentLengthHeader: updateContentLengthHeader,
    detectStep: detectStep
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }

  if (typeof $request !== "undefined" && typeof $done === "function") {
    var env = {
      log: function (msg) {
        if (typeof console !== "undefined" && console.log) console.log(msg);
      },
      notify: function (title, subtitle, body) {
        if (
          typeof $notification !== "undefined" &&
          typeof $notification.post === "function"
        ) {
          $notification.post(title, subtitle, body);
        }
      }
    };
    var result = processRequest(
      $request,
      typeof $argument === "string" ? $argument : "",
      env
    );
    $done(result || {});
  }
})();
