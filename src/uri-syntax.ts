// RFC 3986 Appendix A: ASCII syntax, with percent octets left uninterpreted.
// https://www.rfc-editor.org/rfc/rfc3986#appendix-A
const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const port = /^[0-9]*(?![\s\S])/u;
const futureAddress = /^[Vv][0-9A-Fa-f]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+(?![\s\S])/u;
const commonPunctuation = "-._~!$&'()*+,;=";

function hex(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

// A scanner avoids regex-engine execution limits becoming an implicit URI size
// limit. The common set is unreserved / sub-delims / pct-encoded; extras depend
// on the component. Percent octets are checked but never decoded.
function validCharacters(value: string, extra: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      commonPunctuation.includes(value[index]!) ||
      extra.includes(value[index]!)
    )
      continue;
    if (code !== 37 || !hex(value.charCodeAt(index + 1)) || !hex(value.charCodeAt(index + 2))) return false;
    index += 2;
  }
  return true;
}

/** Scheme recognition precedes percent decoding; encoded letters are not a scheme. */
export function hasUriScheme(value: string): boolean {
  return scheme.test(value);
}

/** Generic URI-reference syntax only: no repair, decoding, lookup or scheme policy. */
export function isUriReference(value: string): boolean {
  const hash = value.indexOf("#");
  if (hash >= 0 && !validCharacters(value.slice(hash + 1), ":@/?")) return false;
  const reference = hash < 0 ? value : value.slice(0, hash);
  const question = reference.indexOf("?");
  if (question >= 0 && !validCharacters(reference.slice(question + 1), ":@/?")) return false;
  const hierarchy = question < 0 ? reference : reference.slice(0, question);
  const prefix = scheme.exec(hierarchy)?.[0];
  let path = prefix ? hierarchy.slice(prefix.length) : hierarchy;
  if (path.startsWith("//")) {
    const slash = path.indexOf("/", 2);
    const authority = slash < 0 ? path.slice(2) : path.slice(2, slash);
    if (!validAuthority(authority)) return false;
    path = slash < 0 ? "" : path.slice(slash);
  } else if (!prefix && !path.startsWith("/")) {
    // A colon is allowed in later path segments, but not a path-noscheme head.
    const slash = path.indexOf("/");
    if ((slash < 0 ? path : path.slice(0, slash)).includes(":")) return false;
  }
  return validCharacters(path, ":@/");
}

const byte = "(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const address4 = new RegExp(`^${byte}(?:\\.${byte}){3}(?![\\s\\S])`, "u");

/** An IPv6 address of RFC 3986, which has no zone: eight groups, or fewer around one `::`. */
function isAddress6(text: string): boolean {
  const halves = text.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half ? half.split(":") : []));
  // The last two groups can have the form of an IPv4 address, but only at the end of the text.
  const short = address4.test(groups.at(-1) ?? "") && !text.endsWith("::");
  if (short) groups.splice(-1, 1, "0", "0");
  return groups.every((group) => /^[0-9A-Fa-f]{1,4}(?![\s\S])/u.test(group)) && (halves.length === 2 ? groups.length < 8 : groups.length === 8);
}

function validAuthority(authority: string): boolean {
  const at = authority.lastIndexOf("@");
  if (at >= 0 && !validCharacters(authority.slice(0, at), ":")) return false;
  const hostPort = authority.slice(at + 1);
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return false;
    const address = hostPort.slice(1, close),
      suffix = hostPort.slice(close + 1);
    if (suffix && (!suffix.startsWith(":") || !port.test(suffix.slice(1)))) return false;
    return futureAddress.test(address) || isAddress6(address);
  }
  const colon = hostPort.indexOf(":");
  if (colon >= 0 && !port.test(hostPort.slice(colon + 1))) return false;
  // IPv4-looking names that are not IPv4 literals can still be reg-names.
  // Generic syntax permits empty hosts/ports and does not bound numeric ports.
  return validCharacters(colon < 0 ? hostPort : hostPort.slice(0, colon), "");
}
