import { isHttpUrl } from './util.js';

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

const LIMITS = {
  text: 200000,
  title: 1000,
  author: 200,
  linkText: 500,
  mediaText: 500,
  links: 100,
  media: 50,
  threadTweets: 50,
  threadText: 20000
};

function cut(value, max) {
  const text = asString(value);
  return text.length > max ? text.slice(0, max) : text;
}

function normalizeAuthor(author) {
  if (!author || typeof author !== 'object') return null;
  const name = cut(author.name, LIMITS.author).trim();
  const handle = cut(author.handle, LIMITS.author).trim().replace(/^@/, '');
  if (!name && !handle) return null;
  return { name: name || handle, handle };
}

function normalizeLinks(links) {
  if (!Array.isArray(links)) return [];
  const out = [];
  const seen = new Set();
  for (const link of links) {
    if (out.length >= LIMITS.links) break;
    if (!link || typeof link !== 'object') continue;
    const url = cut(link.url, 2000).trim();
    if (!isHttpUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push({ url, text: cut(link.text, LIMITS.linkText) });
  }
  return out;
}

function isUploadUrl(value) {
  return /^\/uploads\/[a-f0-9-]{36}\.(?:png|jpe?g|webp|gif)$/i.test(value);
}

function normalizeMediaUrl(value) {
  const url = cut(value, 2000).trim();
  if (isHttpUrl(url) || isUploadUrl(url)) return url;
  return '';
}

function normalizeMedia(media) {
  if (!Array.isArray(media)) return [];
  const out = [];
  for (const item of media) {
    if (out.length >= LIMITS.media) break;
    if (!item || typeof item !== 'object') continue;
    const url = normalizeMediaUrl(item.url);
    const previewUrl = normalizeMediaUrl(item.previewUrl);
    const posterUrl = normalizeMediaUrl(item.posterUrl);
    if (!url && !previewUrl && !posterUrl) continue;
    const type = cut(item.type, 50).trim().toLowerCase();
    out.push({
      type: ['image', 'video', 'gif'].includes(type) ? type : 'image',
      url,
      previewUrl,
      posterUrl,
      alt: cut(item.alt, LIMITS.mediaText),
      caption: cut(item.caption, LIMITS.mediaText),
      width: clampNumber(item.width, 0, 20000),
      height: clampNumber(item.height, 0, 20000),
      durationMs: clampNumber(item.durationMs, 0, 24 * 3600 * 1000)
    });
  }
  return out;
}

function clampNumber(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeThreadTweet(tweet) {
  if (!tweet || typeof tweet !== 'object') return null;
  const content = tweet.content && typeof tweet.content === 'object' ? tweet.content : {};
  const text = cut(content.text, LIMITS.threadText);
  const rawUrl = cut(tweet.url, 2000).trim();
  const url = isHttpUrl(rawUrl) ? rawUrl : '';
  if (!text && !url) return null;
  return {
    id: cut(tweet.id, 500) || url,
    url,
    author: normalizeAuthor(tweet.author),
    publishedAt: cut(tweet.publishedAt, 100) || null,
    content: {
      text,
      language: cut(content.language, 50) || null
    },
    links: normalizeLinks(tweet.links),
    media: normalizeMedia(tweet.media)
  };
}

function normalizeThread(thread) {
  if (!thread || typeof thread !== 'object') return null;
  const source = Array.isArray(thread.tweets) ? thread.tweets : [];
  const tweets = [];
  for (const tweet of source) {
    if (tweets.length >= LIMITS.threadTweets) break;
    const normalized = normalizeThreadTweet(tweet);
    if (normalized) tweets.push(normalized);
  }
  if (!tweets.length) return null;
  const rawUrl = cut(thread.url, 2000).trim();
  return {
    id: cut(thread.id, 500) || `thread:${tweets[0].id}`,
    url: isHttpUrl(rawUrl) ? rawUrl : tweets[0].url,
    author: normalizeAuthor(thread.author) || tweets[0].author,
    tweets
  };
}

function normalizeQuoted(quoted) {
  if (!quoted || typeof quoted !== 'object') return null;
  const content = quoted.content && typeof quoted.content === 'object' ? quoted.content : {};
  const text = cut(content.text, LIMITS.text);
  const rawUrl = cut(quoted.url, 2000).trim();
  const url = isHttpUrl(rawUrl) ? rawUrl : '';
  if (!text && !url) return null;
  return {
    id: cut(quoted.id, 500),
    url,
    author: normalizeAuthor(quoted.author),
    publishedAt: cut(quoted.publishedAt, 100) || null,
    content: { text },
    links: normalizeLinks(quoted.links),
    media: normalizeMedia(quoted.media)
  };
}

const PROCESSING_MODES = new Set(['save', 'classify', 'full']);

export function validateCapture(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fail('invalid_json', '请求体必须是 JSON 对象');
  }
  if (raw.schema !== 'xtr.capture/1') {
    return fail('unsupported_schema', '不支持的 schema，应为 xtr.capture/1');
  }
  const id = asString(raw.id).trim();
  if (!id) return fail('missing_id', '缺少 id');
  if (id.length > 500) return fail('invalid_id', 'id 过长');
  const capturedAt = asString(raw.capturedAt).trim();
  if (!capturedAt || Number.isNaN(new Date(capturedAt).getTime())) {
    return fail('invalid_captured_at', 'capturedAt 不是有效的 ISO 时间');
  }
  const source = raw.source;
  if (!source || typeof source !== 'object') return fail('invalid_source', '缺少 source');
  const isManual = source.platform === 'manual';
  if (!isManual && source.platform !== 'x') {
    return fail('unsupported_platform', '只接受 X 内容或手动笔记');
  }
  if (isManual) {
    if (source.type !== 'note') {
      return fail('invalid_source_type', '手动内容的 source.type 必须是 note');
    }
  } else if (source.type !== 'tweet' && source.type !== 'article') {
    return fail('invalid_source_type', 'source.type 必须是 tweet 或 article');
  }
  const sourceUrl = asString(source.url).trim();
  if (isManual) {
    if (sourceUrl && !isHttpUrl(sourceUrl)) {
      return fail('invalid_source_url', 'source.url 必须是 http/https 地址');
    }
  } else if (!isHttpUrl(sourceUrl)) {
    return fail('invalid_source_url', 'source.url 必须是 http/https 地址');
  }
  const content = raw.content;
  if (!content || typeof content !== 'object') return fail('invalid_content', '缺少 content');
  const rawText = asString(content.text);
  if (!isManual && !rawText.trim()) return fail('empty_text', 'content.text 不能为空');
  const text = rawText.slice(0, LIMITS.text);
  const textFormat = isManual && content.format === 'markdown' ? 'markdown' : 'plain';
  const links = normalizeLinks(raw.links);
  const media = normalizeMedia(raw.media);
  if (isManual && !text.trim() && !links.length && !media.length) {
    return fail('empty_content', '至少需要文字、链接或图片中的一项');
  }

  const capture = {
    schema: 'xtr.capture/1',
    id,
    capturedAt,
    processingMode: PROCESSING_MODES.has(raw.processingMode) ? raw.processingMode : null,
    agentId: cut(raw.agentId ?? raw.agent_id, 50).trim() || null,
    source: {
      platform: isManual ? 'manual' : 'x',
      type: source.type,
      url: sourceUrl,
      author: normalizeAuthor(source.author),
      publishedAt: cut(source.publishedAt, 100) || null,
      language: cut(source.language, 50) || null
    },
    content: {
      title: content.title === null || content.title === undefined
        ? null
        : cut(content.title, LIMITS.title),
      text,
      format: textFormat,
      truncated: Boolean(content.truncated) || rawText.length > LIMITS.text
    },
    links,
    quoted: normalizeQuoted(raw.quoted),
    media,
    thread: normalizeThread(raw.thread),
    client: raw.client && typeof raw.client === 'object'
      ? { name: cut(raw.client.name, 100), version: cut(raw.client.version, 100) }
      : { name: '', version: '' }
  };
  return { ok: true, capture };
}
