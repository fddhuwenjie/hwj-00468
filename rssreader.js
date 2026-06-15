#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const readline = require('readline');
const Database = require('better-sqlite3');
const { parseStringPromise } = require('xml2js');
const chalk = require('chalk');

const PROFILES_DIR = path.join(__dirname, 'profiles');
let DB_PATH = path.join(__dirname, 'rssreader.db');
const CONFIG_PATH = path.join(__dirname, 'rssreader.json');
const MOCKS_DIR = path.join(__dirname, 'mocks');
const CURRENT_PROFILE_FILE = path.join(__dirname, '.current_profile');

const MOCK_FEED_MAP = {
  'https://tech-daily.example.com/feed.xml': 'tech.xml',
  'https://code-tao.example.com/feed.atom': 'programming.xml',
  'https://design-inspire.example.com/feed.xml': 'design.xml',
};

const MOCK_ETAGS = {
  'https://tech-daily.example.com/feed.xml': 'etag-tech-v1',
  'https://code-tao.example.com/feed.atom': 'etag-code-v1',
  'https://design-inspire.example.com/feed.xml': 'etag-design-v1',
};

const MOCK_LAST_MODIFIED = {
  'https://tech-daily.example.com/feed.xml': 'Mon, 15 Jun 2026 08:00:00 GMT',
  'https://code-tao.example.com/feed.atom': 'Mon, 15 Jun 2026 08:00:00 GMT',
  'https://design-inspire.example.com/feed.xml': 'Mon, 15 Jun 2026 09:00:00 GMT',
};

let db;

function getCurrentProfile() {
  if (fs.existsSync(CURRENT_PROFILE_FILE)) {
    return fs.readFileSync(CURRENT_PROFILE_FILE, 'utf-8').trim();
  }
  return 'default';
}

function setCurrentProfile(name) {
  fs.writeFileSync(CURRENT_PROFILE_FILE, name, 'utf-8');
}

function initProfileDB(profileName) {
  if (!fs.existsSync(PROFILES_DIR)) {
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
  }
  
  if (profileName === 'default') {
    DB_PATH = path.join(__dirname, 'rssreader.db');
  } else {
    DB_PATH = path.join(PROFILES_DIR, `${profileName}.db`);
  }
}

function initDB() {
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE NOT NULL,
      title TEXT,
      feed_type TEXT,
      etag TEXT,
      last_modified TEXT,
      last_fetched TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      author TEXT,
      published TEXT,
      summary TEXT,
      link TEXT,
      content TEXT,
      categories TEXT,
      read INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0,
      uid TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (feed_id) REFERENCES feeds(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      action TEXT NOT NULL,
      feed_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (feed_id) REFERENCES feeds(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS read_later (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL UNIQUE,
      priority INTEGER DEFAULT 3,
      added_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reading_progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL UNIQUE,
      read_percent INTEGER DEFAULT 0,
      last_position INTEGER DEFAULT 0,
      total_length INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS fetch_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id INTEGER NOT NULL,
      success INTEGER DEFAULT 1,
      response_time INTEGER DEFAULT 0,
      error_message TEXT,
      fetched_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (feed_id) REFERENCES feeds(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reading_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL,
      read_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_uid ON articles(uid);
    CREATE INDEX IF NOT EXISTS idx_articles_feed_id ON articles(feed_id);
    CREATE INDEX IF NOT EXISTS idx_articles_read ON articles(read);
    CREATE INDEX IF NOT EXISTS idx_articles_starred ON articles(starred);
    CREATE INDEX IF NOT EXISTS idx_read_later_priority ON read_later(priority);
    CREATE INDEX IF NOT EXISTS idx_fetch_stats_feed_id ON fetch_stats(feed_id);
    CREATE INDEX IF NOT EXISTS idx_fetch_stats_fetched_at ON fetch_stats(fetched_at);
    CREATE INDEX IF NOT EXISTS idx_reading_history_read_at ON reading_history(read_at);
  `);
}

function loadConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
  }
  return { scheduleInterval: 30, lastFetch: null };
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

function getConfigValue(key) {
  const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setConfigValue(key, value) {
  db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(key, value);
}

function stripHtml(html) {
  if (!html) return '';
  let text = html;
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/p>/gi, '\n\n');
  text = text.replace(/<\/div>/gi, '\n');
  text = text.replace(/<\/li>/gi, '\n');
  text = text.replace(/<li>/gi, '- ');
  text = text.replace(/<\/h[1-6]>/gi, '\n\n');
  text = text.replace(/<h[1-6][^>]*>/gi, '');
  text = text.replace(/<blockquote[^>]*>/gi, '> ');
  text = text.replace(/<\/blockquote>/gi, '\n');
  text = text.replace(/<strong[^>]*>|<\/strong>/gi, '**');
  text = text.replace(/<em[^>]*>|<\/em>/gi, '_');
  text = text.replace(/<a[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/gi, '$2 ($1)');
  text = text.replace(/<[^>]+>/g, '');
  text = text.replace(/&amp;/g, '&');
  text = text.replace(/&lt;/g, '<');
  text = text.replace(/&gt;/g, '>');
  text = text.replace(/&quot;/g, '"');
  text = text.replace(/&#39;/g, "'");
  text = text.replace(/&nbsp;/g, ' ');
  text = text.replace(/\n{3,}/g, '\n\n');
  text = text.trim();
  return text;
}

function parseFeedXml(xmlText, url) {
  return parseStringPromise(xmlText, { trim: true, explicitArray: false }).then(result => {
    if (result.rss && result.rss.channel) {
      return parseRss2(result.rss.channel, url);
    } else if (result.feed) {
      return parseAtom(result.feed, url);
    }
    throw new Error('Unrecognized feed format');
  });
}

function getVal(obj) {
  if (obj === null || obj === undefined) return '';
  if (typeof obj === 'string') return obj;
  if (typeof obj === 'number') return String(obj);
  if (typeof obj !== 'object') return String(obj);
  if (Array.isArray(obj)) return obj.map(o => getVal(o)).join('');
  if (obj._ !== undefined && obj._ !== null) return String(obj._);
  const keys = Object.keys(obj).filter(k => k !== '$');
  if (keys.length === 0) return '';
  return keys.map(k => {
    const val = obj[k];
    if (Array.isArray(val)) {
      return val.map(v => {
        if (typeof v === 'string') return `<${k}>${v}</${k}>`;
        return `<${k}>${getVal(v)}</${k}>`;
      }).join('');
    }
    if (typeof val === 'object' && val !== null) return `<${k}>${getVal(val)}</${k}>`;
    return `<${k}>${String(val)}</${k}>`;
  }).join('');
}

function getContentVal(obj) {
  if (obj === null || obj === undefined) return '';
  if (typeof obj === 'string') return obj;
  if (typeof obj === 'number') return String(obj);
  if (typeof obj !== 'object') return String(obj);
  if (Array.isArray(obj)) return obj.map(o => getContentVal(o)).join('');
  if (obj._ !== undefined && obj._ !== null && String(obj._).trim()) return String(obj._);
  const keys = Object.keys(obj).filter(k => k !== '$');
  if (keys.length === 0) {
    if (obj.$ && obj.$.type === 'html') return '';
    return '';
  }
  return keys.map(k => {
    const val = obj[k];
    if (Array.isArray(val)) {
      return val.map(v => {
        const inner = getContentVal(v);
        return inner ? `<${k}>${inner}</${k}>` : '';
      }).join('');
    }
    const inner = getContentVal(val);
    return inner ? `<${k}>${inner}</${k}>` : '';
  }).join('');
}

function parseRss2(channel, url) {
  const title = getVal(channel.title);
  const items = Array.isArray(channel.item) ? channel.item : channel.item ? [channel.item] : [];

  const articles = items.map(item => {
    const content = item['content:encoded'] || item.description || '';
    const categories = item.category
      ? (Array.isArray(item.category) ? item.category : [item.category])
      : [];
    return {
      title: getVal(item.title),
      author: getVal(item.author || item['dc:creator'] || ''),
      published: getVal(item.pubDate),
      summary: getContentVal(item.description),
      link: getVal(item.link),
      content: getContentVal(content),
      categories: categories.map(c => getVal(c)),
      uid: getVal(item.guid || item.link),
    };
  });

  return { title, feedType: 'rss', articles };
}

function parseAtom(feed, url) {
  const title = getVal(feed.title);
  const entries = Array.isArray(feed.entry) ? feed.entry : feed.entry ? [feed.entry] : [];

  const articles = entries.map(entry => {
    const content = entry.content ? getContentVal(entry.content) : '';
    const categories = entry.category
      ? (Array.isArray(entry.category) ? entry.category : [entry.category])
      : [];
    const link = entry.link
      ? (Array.isArray(entry.link)
        ? (entry.link.find(l => l.$ && l.$.rel === 'alternate') || entry.link[0])
        : entry.link)
      : null;
    const href = link && link.$ ? link.$.href : (typeof link === 'string' ? link : '');

    return {
      title: getVal(entry.title),
      author: entry.author ? getVal(entry.author.name) : '',
      published: getVal(entry.published || entry.updated),
      summary: getVal(entry.summary),
      link: href,
      content: content,
      categories: categories.map(c => (c.$ ? c.$.term : getVal(c))),
      uid: getVal(entry.id),
    };
  });

  return { title, feedType: 'atom', articles };
}

function fetchFromUrl(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, { timeout: 15000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: data,
        });
      });
    }).on('error', reject);
  });
}

function recordFetchStat(feedId, success, responseTime, errorMessage) {
  db.prepare('INSERT INTO fetch_stats (feed_id, success, response_time, error_message) VALUES (?, ?, ?, ?)')
    .run(feedId, success ? 1 : 0, responseTime, errorMessage || null);
}

async function fetchFeed(feedRow) {
  const url = feedRow.url;
  const mockFile = MOCK_FEED_MAP[url];
  const startTime = Date.now();

  if (mockFile) {
    const mockPath = path.join(MOCKS_DIR, mockFile);
    if (fs.existsSync(mockPath)) {
      const xmlText = fs.readFileSync(mockPath, 'utf-8');
      const parsed = await parseFeedXml(xmlText, url);

      if (feedRow.etag === MOCK_ETAGS[url] && feedRow.last_modified === MOCK_LAST_MODIFIED[url]) {
        return { feed: parsed, newCount: 0, notModified: true };
      }

      db.prepare('UPDATE feeds SET etag = ?, last_modified = ?, last_fetched = datetime(\'now\') WHERE id = ?')
        .run(MOCK_ETAGS[url], MOCK_LAST_MODIFIED[url], feedRow.id);
      db.prepare('UPDATE feeds SET title = ? WHERE id = ?').run(parsed.title, feedRow.id);

      const newCount = saveArticles(feedRow.id, parsed.articles);
      const responseTime = Date.now() - startTime;
      recordFetchStat(feedRow.id, true, responseTime, null);
      return { feed: parsed, newCount, notModified: false };
    }
  }

  try {
    const headers = {};
    if (feedRow.etag) headers['If-None-Match'] = feedRow.etag;
    if (feedRow.last_modified) headers['If-Modified-Since'] = feedRow.last_modified;

    const res = await fetchFromUrl(url);
    const responseTime = Date.now() - startTime;

    if (res.statusCode === 304) {
      recordFetchStat(feedRow.id, true, responseTime, null);
      return { feed: null, newCount: 0, notModified: true };
    }

    if (res.statusCode !== 200) {
      console.error(chalk.red(`  ✗ ${url}: HTTP ${res.statusCode}`));
      recordFetchStat(feedRow.id, false, responseTime, `HTTP ${res.statusCode}`);
      return { feed: null, newCount: 0, notModified: false };
    }

    const parsed = await parseFeedXml(res.body, url);
    const etag = res.headers.etag || null;
    const lastMod = res.headers['last-modified'] || null;

    db.prepare('UPDATE feeds SET etag = ?, last_modified = ?, last_fetched = datetime(\'now\'), title = ? WHERE id = ?')
      .run(etag, lastMod, parsed.title, feedRow.id);

    const newCount = saveArticles(feedRow.id, parsed.articles);
    recordFetchStat(feedRow.id, true, responseTime, null);
    return { feed: parsed, newCount, notModified: false };
  } catch (err) {
    console.error(chalk.red(`  ✗ ${url}: ${err.message}`));
    const responseTime = Date.now() - startTime;
    recordFetchStat(feedRow.id, false, responseTime, err.message);
    return { feed: null, newCount: 0, notModified: false };
  }
}

function saveArticles(feedId, articles) {
  let newCount = 0;
  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO articles (feed_id, title, author, published, summary, link, content, categories, uid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const art of articles) {
    const uid = art.uid || art.link || `${feedId}-${art.title}`;
    const result = insertStmt.run(
      feedId,
      art.title,
      art.author,
      art.published,
      art.summary,
      art.link,
      art.content,
      JSON.stringify(art.categories),
      uid
    );
    if (result.changes > 0) newCount++;
  }

  applyRules(feedId);
  return newCount;
}

function applyRules(feedId) {
  const rules = db.prepare('SELECT * FROM rules').all();
  const articles = db.prepare('SELECT * FROM articles WHERE feed_id = ? AND hidden = 0').all(feedId);

  for (const article of articles) {
    for (const rule of rules) {
      if (rule.feed_id && rule.feed_id !== feedId) continue;
      let matched = false;

      if (rule.rule_type === 'keyword') {
        const kw = rule.pattern.toLowerCase();
        if (article.title.toLowerCase().includes(kw) || (article.summary && article.summary.toLowerCase().includes(kw))) {
          matched = true;
        }
      } else if (rule.rule_type === 'author') {
        if (article.author && article.author.toLowerCase() === rule.pattern.toLowerCase()) {
          matched = true;
        }
      } else if (rule.rule_type === 'regex') {
        try {
          const re = new RegExp(rule.pattern, 'i');
          if (re.test(article.title) || re.test(article.summary || '')) {
            matched = true;
          }
        } catch (e) { /* skip invalid regex */ }
      }

      if (matched) {
        if (rule.action === 'highlight') {
          db.prepare('UPDATE articles SET starred = 1 WHERE id = ?').run(article.id);
        } else if (rule.action === 'silence') {
          db.prepare('UPDATE articles SET hidden = 1 WHERE id = ?').run(article.id);
        }
      }
    }
  }
}

function cmdAdd(url) {
  if (!url) {
    console.error(chalk.red('请提供Feed URL'));
    process.exit(1);
  }

  try {
    const result = db.prepare('INSERT INTO feeds (url) VALUES (?)').run(url);
    console.log(chalk.green(`✓ 已添加订阅: ${url} (ID: ${result.lastInsertRowid})`));
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      console.error(chalk.yellow('该订阅源已存在'));
    } else {
      console.error(chalk.red(`添加失败: ${err.message}`));
    }
  }
}

function cmdRemove(idOrUrl) {
  if (!idOrUrl) {
    console.error(chalk.red('请提供订阅源ID或URL'));
    process.exit(1);
  }

  let result;
  const num = parseInt(idOrUrl);
  if (!isNaN(num)) {
    result = db.prepare('DELETE FROM feeds WHERE id = ?').run(num);
  } else {
    result = db.prepare('DELETE FROM feeds WHERE url = ?').run(idOrUrl);
  }

  if (result.changes > 0) {
    console.log(chalk.green('✓ 已删除订阅'));
  } else {
    console.error(chalk.yellow('未找到指定订阅源'));
  }
}

function cmdList() {
  const feeds = db.prepare(`
    SELECT f.*,
      COUNT(a.id) as total_articles,
      SUM(CASE WHEN a.read = 0 AND a.hidden = 0 THEN 1 ELSE 0 END) as unread_count
    FROM feeds f
    LEFT JOIN articles a ON a.feed_id = f.id
    GROUP BY f.id
    ORDER BY f.id
  `).all();

  if (feeds.length === 0) {
    console.log(chalk.gray('暂无订阅源，使用 add <URL> 添加'));
    return;
  }

  console.log(chalk.bold('\n📋 订阅源列表\n'));
  for (const feed of feeds) {
    console.log(chalk.cyan(`  [${feed.id}]`) + chalk.white(` ${feed.title || feed.url}`));
    console.log(chalk.gray(`      URL: ${feed.url}`));
    console.log(chalk.gray(`      类型: ${feed.feed_type || '未知'}`));
    console.log(chalk.gray(`      最后更新: ${feed.last_fetched || '未抓取'}`));
    const unread = feed.unread_count || 0;
    const unreadStr = unread > 0 ? chalk.red(`${unread} 未读`) : chalk.green('0 未读');
    console.log(`      未读条目: ${unreadStr}`);
    console.log();
  }
}

function cmdImportOpml(filePath) {
  if (!filePath) {
    console.error(chalk.red('请提供OPML文件路径'));
    process.exit(1);
  }

  const xml = fs.readFileSync(filePath, 'utf-8');
  parseStringPromise(xml, { trim: true, explicitArray: false }).then(result => {
    const outlines = [];
    function extractOutlines(body) {
      if (!body) return;
      const oList = body.outline;
      if (!oList) return;
      const arr = Array.isArray(oList) ? oList : [oList];
      for (const o of arr) {
        if (o.$ && o.$.xmlUrl) {
          outlines.push({ title: o.$.title || o.$.text || '', url: o.$.xmlUrl });
        } else if (o.outline) {
          extractOutlines({ outline: o.outline });
        }
      }
    }
    extractOutlines(result.opml ? result.opml.body : result);

    let added = 0;
    for (const o of outlines) {
      try {
        db.prepare('INSERT INTO feeds (url, title) VALUES (?, ?)').run(o.url, o.title);
        added++;
      } catch (e) {
        // skip duplicate
      }
    }
    console.log(chalk.green(`✓ 从OPML导入 ${added} 个订阅源 (共 ${outlines.length} 个)`));
  }).catch(err => {
    console.error(chalk.red(`OPML解析失败: ${err.message}`));
  });
}

function cmdExportOpml(filePath) {
  if (!filePath) {
    console.error(chalk.red('请提供导出文件路径'));
    process.exit(1);
  }

  const feeds = db.prepare('SELECT * FROM feeds').all();
  let xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
  xml += '<opml version="2.0">\n';
  xml += '  <head>\n';
  xml += '    <title>RSS Reader Subscriptions</title>\n';
  xml += '  </head>\n';
  xml += '  <body>\n';
  for (const f of feeds) {
    const title = (f.title || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const url = f.url.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    xml += `    <outline type="rss" text="${title}" title="${title}" xmlUrl="${url}" />\n`;
  }
  xml += '  </body>\n';
  xml += '</opml>\n';

  fs.writeFileSync(filePath, xml, 'utf-8');
  console.log(chalk.green(`✓ 已导出 ${feeds.length} 个订阅源到 ${filePath}`));
}

async function cmdFetch() {
  const feeds = db.prepare('SELECT * FROM feeds').all();
  if (feeds.length === 0) {
    console.log(chalk.gray('暂无订阅源，使用 add <URL> 添加'));
    return;
  }

  console.log(chalk.bold('\n🔄 抓取订阅源...\n'));
  let totalNew = 0;

  for (const feed of feeds) {
    const feedTitle = feed.title || feed.url;
    process.stdout.write(`  抓取 ${chalk.cyan(feedTitle)} ... `);
    const result = await fetchFeed(feed);

    if (result.notModified) {
      console.log(chalk.gray('无更新'));
    } else if (result.newCount > 0) {
      console.log(chalk.green(`${result.newCount} 篇新文章`));
      totalNew += result.newCount;
    } else {
      console.log(chalk.gray('无新文章'));
    }
  }

  console.log(chalk.bold(`\n📊 共发现 ${chalk.green(totalNew)} 篇新文章`));

  setConfigValue('lastFetch', new Date().toISOString());
  if (totalNew > 0) {
    exportUnreadMarkdown();
  }
}

function updateReadingProgress(articleId, position, totalLength) {
  const readPercent = totalLength > 0 ? Math.min(100, Math.round((position / totalLength) * 100)) : 0;
  
  db.prepare(`
    INSERT OR REPLACE INTO reading_progress (article_id, read_percent, last_position, total_length, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
  `).run(articleId, readPercent, position, totalLength);

  if (readPercent >= 100) {
    db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(articleId);
    db.prepare('INSERT OR IGNORE INTO reading_history (article_id, read_at) VALUES (?, datetime(\'now\'))').run(articleId);
    db.prepare('DELETE FROM read_later WHERE article_id = ?').run(articleId);
  }
}

function getReadingProgress(articleId) {
  return db.prepare('SELECT * FROM reading_progress WHERE article_id = ?').get(articleId);
}

async function displayArticleWithPagination(article, text) {
  const lines = text.split('\n');
  const pageSize = process.stdout.rows ? process.stdout.rows - 5 : 20;
  let currentPage = 0;
  const totalPages = Math.max(1, Math.ceil(lines.length / pageSize));
  const totalLength = text.length;

  const progress = getReadingProgress(article.id);
  if (progress && progress.last_position > 0) {
    const startLine = Math.floor((progress.last_position / totalLength) * lines.length);
    currentPage = Math.floor(startLine / pageSize);
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true
  });

  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);

  const displayPage = () => {
    console.clear();
    console.log(chalk.bold(`${'='.repeat(60)}`));
    console.log(chalk.bold.cyan(`  ${article.title}`));
    console.log(chalk.gray(`${'='.repeat(60)}`));
    console.log(chalk.gray(`  来源: ${article.feed_title}`));
    console.log(chalk.gray(`  作者: ${article.author || '未知'}`));
    console.log(chalk.gray(`  发布: ${article.published || '未知'}`));
    console.log(chalk.gray(`  链接: ${article.link || '无'}`));

    let cats = [];
    try { cats = JSON.parse(article.categories || '[]'); } catch (e) {}
    if (cats.length > 0) {
      console.log(chalk.gray(`  标签: ${cats.join(', ')}`));
    }

    const status = [];
    const currentProgress = getReadingProgress(article.id);
    const progressPercent = currentProgress ? currentProgress.read_percent : 0;
    if (progressPercent > 0) status.push(`阅读进度: ${progressPercent}%`);
    if (article.starred) status.push('⭐ 星标');
    if (status.length) console.log(chalk.gray(`  状态: ${status.join(' | ')}`));

    console.log(chalk.gray(`${'─'.repeat(60)}`));

    const start = currentPage * pageSize;
    const end = Math.min(start + pageSize, lines.length);
    for (let i = start; i < end; i++) {
      console.log(lines[i]);
    }

    const position = Math.min(totalLength, Math.round(((currentPage + 1) * pageSize / lines.length) * totalLength));
    updateReadingProgress(article.id, position, totalLength);

    const updatedProgress = getReadingProgress(article.id);
    const barWidth = 40;
    const filled = Math.round((updatedProgress.read_percent / 100) * barWidth);
    const progressBar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);
    
    console.log(chalk.gray(`\n${'─'.repeat(60)}`));
    console.log(chalk.cyan(`  进度: [${progressBar}] ${updatedProgress.read_percent}%`));
    console.log(chalk.gray(`  第 ${currentPage + 1}/${totalPages} 页 │ 空格/↓: 下页 │ ↑: 上页 │ q: 退出`));
  };

  return new Promise((resolve) => {
    displayPage();

    const onKeypress = (str, key) => {
      if (key.name === 'q' || key.ctrl && key.name === 'c') {
        process.stdin.setRawMode(false);
        process.stdin.removeListener('keypress', onKeypress);
        rl.close();
        console.log('\n');
        resolve();
      } else if (key.name === 'space' || key.name === 'enter' || key.name === 'down' || key.name === 'j') {
        if (currentPage < totalPages - 1) {
          currentPage++;
          displayPage();
        }
      } else if (key.name === 'up' || key.name === 'k') {
        if (currentPage > 0) {
          currentPage--;
          displayPage();
        }
      } else if (key.name === 'home' || key.name === 'g') {
        currentPage = 0;
        displayPage();
      } else if (key.name === 'end' || key.name === 'G') {
        currentPage = totalPages - 1;
        displayPage();
      }
    };

    process.stdin.on('keypress', onKeypress);
  });
}

function cmdRead(articleId) {
  if (!articleId) {
    console.error(chalk.red('请提供文章ID'));
    process.exit(1);
  }

  const article = db.prepare(`
    SELECT a.*, f.title as feed_title, f.url as feed_url
    FROM articles a
    JOIN feeds f ON a.feed_id = f.id
    WHERE a.id = ? AND a.hidden = 0
  `).get(parseInt(articleId));

  if (!article) {
    console.error(chalk.yellow('未找到该文章'));
    return;
  }

  let text = '';
  if (article.content) {
    text = stripHtml(article.content);
  } else if (article.summary) {
    text = stripHtml(article.summary);
  } else {
    text = '（无正文内容）';
  }

  if (text.length < 500 || !process.stdin.isTTY) {
    db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(article.id);
    db.prepare('INSERT OR IGNORE INTO reading_history (article_id, read_at) VALUES (?, datetime(\'now\'))').run(article.id);
    db.prepare('DELETE FROM read_later WHERE article_id = ?').run(article.id);
    updateReadingProgress(article.id, text.length, text.length);

    console.log(chalk.bold(`\n${'='.repeat(60)}`));
    console.log(chalk.bold.cyan(`  ${article.title}`));
    console.log(chalk.gray(`${'='.repeat(60)}`));
    console.log(chalk.gray(`  来源: ${article.feed_title}`));
    console.log(chalk.gray(`  作者: ${article.author || '未知'}`));
    console.log(chalk.gray(`  发布: ${article.published || '未知'}`));
    console.log(chalk.gray(`  链接: ${article.link || '无'}`));

    let cats = [];
    try { cats = JSON.parse(article.categories || '[]'); } catch (e) {}
    if (cats.length > 0) {
      console.log(chalk.gray(`  标签: ${cats.join(', ')}`));
    }

    const status = [];
    if (article.read) status.push('已读');
    if (article.starred) status.push('⭐ 星标');
    if (status.length) console.log(chalk.gray(`  状态: ${status.join(' | ')}`));

    console.log(chalk.gray(`${'─'.repeat(60)}`));
    console.log(text);
    console.log(chalk.gray(`${'='.repeat(60)}\n`));
  } else {
    displayArticleWithPagination(article, text);
  }
}

function cmdMarkRead(articleId) {
  if (articleId === 'all') {
    db.prepare('UPDATE articles SET read = 1 WHERE read = 0').run();
    console.log(chalk.green('✓ 已将所有文章标记为已读'));
  } else {
    const result = db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(parseInt(articleId));
    if (result.changes > 0) {
      console.log(chalk.green('✓ 已标记为已读'));
    } else {
      console.error(chalk.yellow('未找到该文章'));
    }
  }
}

function cmdMarkUnread(articleId) {
  const result = db.prepare('UPDATE articles SET read = 0 WHERE id = ?').run(parseInt(articleId));
  if (result.changes > 0) {
    console.log(chalk.green('✓ 已标记为未读'));
  } else {
    console.error(chalk.yellow('未找到该文章'));
  }
}

function cmdStar(articleId) {
  const result = db.prepare('UPDATE articles SET starred = 1 WHERE id = ?').run(parseInt(articleId));
  if (result.changes > 0) {
    console.log(chalk.green('✓ 已添加星标'));
  } else {
    console.error(chalk.yellow('未找到该文章'));
  }
}

function cmdUnstar(articleId) {
  const result = db.prepare('UPDATE articles SET starred = 0 WHERE id = ?').run(parseInt(articleId));
  if (result.changes > 0) {
    console.log(chalk.green('✓ 已取消星标'));
  } else {
    console.error(chalk.yellow('未找到该文章'));
  }
}

function cmdArticles(filter) {
  let query = `
    SELECT a.*, f.title as feed_title, rp.read_percent
    FROM articles a
    JOIN feeds f ON a.feed_id = f.id
    LEFT JOIN reading_progress rp ON rp.article_id = a.id
    WHERE a.hidden = 0
  `;
  const params = [];

  if (filter === 'unread') {
    query += ' AND a.read = 0';
  } else if (filter === 'starred') {
    query += ' AND a.starred = 1';
  }

  query += ' ORDER BY a.published DESC, a.id DESC';

  const articles = db.prepare(query).all();

  if (articles.length === 0) {
    console.log(chalk.gray('暂无文章'));
    return;
  }

  console.log(chalk.bold(`\n📰 文章列表 (${filter === 'unread' ? '未读' : filter === 'starred' ? '星标' : '全部'})\n`));
  for (const art of articles) {
    const readMark = art.read ? chalk.gray('●') : chalk.green('●');
    const starMark = art.starred ? chalk.yellow('⭐') : ' ';
    const dateStr = art.published ? new Date(art.published).toLocaleDateString('zh-CN') : '';
    const progressStr = (art.read_percent && art.read_percent > 0 && art.read_percent < 100) 
      ? chalk.cyan(` [${art.read_percent}%]`) 
      : '';
    console.log(`  ${readMark}${starMark} ${chalk.cyan(`[${art.id}]`)} ${chalk.gray(`${art.feed_title}`)} │ ${chalk.white(art.title)}${progressStr} ${chalk.gray(dateStr)}`);
  }
  console.log();
}

function cmdRuleAdd(ruleType, pattern, action, feedId) {
  const validTypes = ['keyword', 'author', 'regex'];
  const validActions = ['highlight', 'silence'];

  if (!validTypes.includes(ruleType)) {
    console.error(chalk.red(`规则类型无效，可选: ${validTypes.join(', ')}`));
    return;
  }
  if (!pattern) {
    console.error(chalk.red('请提供匹配模式'));
    return;
  }
  if (!validActions.includes(action)) {
    console.error(chalk.red(`动作无效，可选: ${validActions.join(', ')}`));
    return;
  }

  if (ruleType === 'regex') {
    try {
      new RegExp(pattern);
    } catch (e) {
      console.error(chalk.red(`正则表达式无效: ${e.message}`));
      return;
    }
  }

  const result = db.prepare('INSERT INTO rules (rule_type, pattern, action, feed_id) VALUES (?, ?, ?, ?)').run(
    ruleType, pattern, action, feedId ? parseInt(feedId) : null
  );
  console.log(chalk.green(`✓ 已添加规则 (ID: ${result.lastInsertRowid}): ${ruleType} "${pattern}" → ${action}`));
}

function cmdRuleRemove(ruleId) {
  const result = db.prepare('DELETE FROM rules WHERE id = ?').run(parseInt(ruleId));
  if (result.changes > 0) {
    console.log(chalk.green('✓ 已删除规则'));
  } else {
    console.error(chalk.yellow('未找到该规则'));
  }
}

function cmdRuleList() {
  const rules = db.prepare(`
    SELECT r.*, f.title as feed_title
    FROM rules r
    LEFT JOIN feeds f ON r.feed_id = f.id
    ORDER BY r.id
  `).all();

  if (rules.length === 0) {
    console.log(chalk.gray('暂无过滤规则，使用 rule add 添加'));
    return;
  }

  console.log(chalk.bold('\n🔧 过滤规则\n'));
  for (const rule of rules) {
    const actionStr = rule.action === 'highlight' ? chalk.yellow('高亮(星标)') : chalk.gray('静默(隐藏)');
    const scope = rule.feed_title ? ` [源: ${rule.feed_title}]` : ' [全局]';
    console.log(`  [${rule.id}] ${chalk.cyan(rule.rule_type)} "${chalk.white(rule.pattern)}" → ${actionStr}${scope}`);
  }
  console.log();
}

function cmdReadLaterAdd(articleId, priorityStr) {
  const id = parseInt(articleId);
  if (!id) {
    console.error(chalk.red('请提供有效的文章ID'));
    return;
  }

  const article = db.prepare('SELECT * FROM articles WHERE id = ? AND hidden = 0').get(id);
  if (!article) {
    console.error(chalk.yellow('未找到该文章'));
    return;
  }

  let priority = 3;
  if (priorityStr) {
    const p = parseInt(priorityStr);
    if (p >= 1 && p <= 5) {
      priority = p;
    } else {
      console.error(chalk.red('优先级必须是 1-5 之间的整数 (1=最高, 5=最低)'));
      return;
    }
  }

  try {
    db.prepare('INSERT OR REPLACE INTO read_later (article_id, priority) VALUES (?, ?)').run(id, priority);
    const priorityLabels = ['', '🔥 最高', '⭐ 高', '📌 中', '📝 低', '💤 最低'];
    console.log(chalk.green(`✓ 已添加到稍后读队列，优先级: ${priority} ${priorityLabels[priority]}`));
  } catch (err) {
    console.error(chalk.red(`添加失败: ${err.message}`));
  }
}

function cmdReadLaterRemove(articleId) {
  const id = parseInt(articleId);
  if (!id) {
    console.error(chalk.red('请提供有效的文章ID'));
    return;
  }

  const result = db.prepare('DELETE FROM read_later WHERE article_id = ?').run(id);
  if (result.changes > 0) {
    console.log(chalk.green('✓ 已从稍后读队列移除'));
  } else {
    console.error(chalk.yellow('该文章不在稍后读队列中'));
  }
}

function cmdReadLaterList() {
  const items = db.prepare(`
    SELECT rl.*, a.title, a.published, f.title as feed_title, a.starred, rp.read_percent
    FROM read_later rl
    JOIN articles a ON a.id = rl.article_id
    JOIN feeds f ON f.id = a.feed_id
    LEFT JOIN reading_progress rp ON rp.article_id = a.id
    WHERE a.hidden = 0
    ORDER BY rl.priority ASC, rl.added_at DESC
  `).all();

  if (items.length === 0) {
    console.log(chalk.gray('稍后读队列为空，使用 readlater add <ID> [priority] 添加'));
    return;
  }

  const priorityLabels = ['', '🔥 最高', '⭐ 高', '📌 中', '📝 低', '💤 最低'];
  const priorityColors = ['', chalk.red, chalk.yellow, chalk.cyan, chalk.blue, chalk.gray];

  console.log(chalk.bold(`\n📚 稍后读队列 (${items.length} 篇)\n`));
  for (const item of items) {
    const priorityColor = priorityColors[item.priority] || chalk.gray;
    const priorityLabel = priorityLabels[item.priority] || '中';
    const starMark = item.starred ? chalk.yellow('⭐') : ' ';
    const dateStr = item.published ? new Date(item.published).toLocaleDateString('zh-CN') : '';
    const progressStr = (item.read_percent && item.read_percent > 0 && item.read_percent < 100)
      ? chalk.cyan(` [${item.read_percent}%]`)
      : '';
    
    console.log(`  ${priorityColor(`[P${item.priority}]`)} ${starMark} ${chalk.cyan(`[${item.article_id}]`)} ${priorityColor(priorityLabel)}`);
    console.log(`      ${chalk.white(item.title)}${progressStr}`);
    console.log(`      ${chalk.gray(`${item.feed_title} │ ${dateStr}`)}`);
    console.log();
  }
}

function cmdToday() {
  const now = Date.now();
  const items = db.prepare(`
    SELECT a.*, f.title as feed_title, rl.priority, rl.added_at, rp.read_percent
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    LEFT JOIN read_later rl ON rl.article_id = a.id
    LEFT JOIN reading_progress rp ON rp.article_id = a.id
    WHERE a.hidden = 0 AND (rl.id IS NOT NULL OR a.starred = 1)
  `).all();

  if (items.length === 0) {
    console.log(chalk.gray('今日暂无推荐，先添加一些稍后读或星标文章吧！'));
    return;
  }

  const scoredItems = items.map(item => {
    let score = 0;
    
    if (item.priority) {
      score += (6 - item.priority) * 20;
    }
    
    if (item.starred) {
      score += 30;
    }
    
    try {
      const pubDate = new Date(item.published).getTime();
      if (pubDate) {
        const ageDays = (now - pubDate) / (1000 * 60 * 60 * 24);
        const decay = Math.exp(-ageDays / 7);
        score *= (0.5 + 0.5 * decay);
      }
    } catch (e) {}
    
    if (item.read_percent && item.read_percent >= 100) {
      score *= 0.1;
    } else if (item.read_percent && item.read_percent > 0) {
      score *= 1.2;
    }
    
    return { ...item, score };
  });

  scoredItems.sort((a, b) => b.score - a.score);
  const topItems = scoredItems.slice(0, 10);

  console.log(chalk.bold(`\n🌟 今日推荐阅读 (${topItems.length} 篇)\n`));
  for (let i = 0; i < topItems.length; i++) {
    const item = topItems[i];
    const starMark = item.starred ? chalk.yellow('⭐') : ' ';
    const laterMark = item.priority ? chalk.cyan('📚') : ' ';
    const dateStr = item.published ? new Date(item.published).toLocaleDateString('zh-CN') : '';
    const progressStr = (item.read_percent && item.read_percent > 0 && item.read_percent < 100)
      ? chalk.cyan(` [${item.read_percent}%]`)
      : '';
    const scoreStr = chalk.gray(`(得分: ${Math.round(item.score)})`);
    
    console.log(`  ${chalk.bold.cyan(`${i + 1}.`)} ${starMark}${laterMark} ${chalk.cyan(`[${item.id}]`)} ${chalk.white(item.title)}${progressStr}`);
    console.log(`     ${chalk.gray(`${item.feed_title} │ ${dateStr} ${scoreStr}`)}`);
    console.log();
  }
}

function cmdHealth() {
  const feeds = db.prepare('SELECT * FROM feeds ORDER BY id').all();

  if (feeds.length === 0) {
    console.log(chalk.gray('暂无订阅源'));
    return;
  }

  console.log(chalk.bold(`\n🏥 订阅源健康检查\n`));

  const thresholdFailures = 3;
  const staleDays = 60;
  const now = new Date();

  let healthyCount = 0;
  let warningCount = 0;
  let errorCount = 0;

  for (const feed of feeds) {
    const recentStats = db.prepare(`
      SELECT * FROM fetch_stats
      WHERE feed_id = ?
      ORDER BY fetched_at DESC
      LIMIT 10
    `).all(feed.id);

    const last30DaysStats = db.prepare(`
      SELECT * FROM fetch_stats
      WHERE feed_id = ? AND fetched_at >= datetime('now', '-30 days')
      ORDER BY fetched_at DESC
    `).all(feed.id);

    const articleCount30Days = db.prepare(`
      SELECT COUNT(*) as count FROM articles
      WHERE feed_id = ? AND published >= datetime('now', '-30 days')
    `).get(feed.id).count;

    const latestArticle = db.prepare(`
      SELECT published FROM articles
      WHERE feed_id = ?
      ORDER BY published DESC
      LIMIT 1
    `).get(feed.id);

    let consecutiveFailures = 0;
    for (const stat of recentStats) {
      if (stat.success === 0) {
        consecutiveFailures++;
      } else {
        break;
      }
    }

    let avgResponseTime = 0;
    const successStats = last30DaysStats.filter(s => s.success === 1);
    if (successStats.length > 0) {
      avgResponseTime = Math.round(successStats.reduce((sum, s) => sum + s.response_time, 0) / successStats.length);
    }

    const failureRate = last30DaysStats.length > 0
      ? Math.round((last30DaysStats.filter(s => s.success === 0).length / last30DaysStats.length) * 100)
      : 0;

    let daysSinceLastArticle = null;
    if (latestArticle && latestArticle.published) {
      try {
        const pubDate = new Date(latestArticle.published);
        daysSinceLastArticle = Math.floor((now - pubDate) / (1000 * 60 * 60 * 24));
      } catch (e) {}
    }

    let status = chalk.green('✓ 正常');
    let statusLevel = 'healthy';
    
    if (consecutiveFailures >= thresholdFailures) {
      status = chalk.red(`✗ 异常 (连续${consecutiveFailures}次失败)`);
      statusLevel = 'error';
      errorCount++;
    } else if (failureRate > 30) {
      status = chalk.yellow(`⚠ 警告 (失败率${failureRate}%)`);
      statusLevel = 'warning';
      warningCount++;
    } else if (daysSinceLastArticle !== null && daysSinceLastArticle > staleDays) {
      status = chalk.yellow(`⚠ 可能已停更 (${daysSinceLastArticle}天无更新)`);
      statusLevel = 'warning';
      warningCount++;
    } else {
      healthyCount++;
    }

    const updateFrequency = articleCount30Days > 0
      ? `${articleCount30Days}篇/30天 (约${Math.round(articleCount30Days / 30 * 10) / 10}篇/天)`
      : '无更新';

    console.log(`${status} ${chalk.cyan(`[${feed.id}]`)} ${chalk.white(feed.title || feed.url)}`);
    console.log(`   ${chalk.gray(`URL: ${feed.url}`)}`);
    console.log(`   ${chalk.gray(`平均响应时间: ${avgResponseTime}ms │ 失败率: ${failureRate}%`)}`);
    console.log(`   ${chalk.gray(`更新频率: ${updateFrequency}`)}`);
    if (daysSinceLastArticle !== null) {
      console.log(`   ${chalk.gray(`最后更新: ${daysSinceLastArticle}天前`)}`);
    }
    if (consecutiveFailures > 0) {
      const lastFailure = recentStats.find(s => s.success === 0);
      if (lastFailure) {
        console.log(`   ${chalk.red(`最后错误: ${lastFailure.error_message || '未知'}`)}`);
      }
    }
    console.log();
  }

  console.log(chalk.bold(`📊 健康状态汇总:`));
  console.log(`  ${chalk.green('正常: ' + healthyCount)}  ${chalk.yellow('警告: ' + warningCount)}  ${chalk.red('异常: ' + errorCount)}`);
  console.log();

  if (errorCount > 0 || warningCount > 0) {
    console.log(chalk.yellow('💡 建议: 对异常源可使用 prune 命令清理，或手动 remove 删除'));
    console.log();
  }
}

function cmdPrune(options) {
  const dryRun = options && options.dryRun;
  const staleDays = options && options.days ? parseInt(options.days) : 30;
  const abnormalOnly = options && options.abnormalOnly;

  const beforeStats = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM feeds) as feed_count,
      (SELECT COUNT(*) FROM articles) as article_count,
      (SELECT COUNT(*) FROM articles WHERE read = 1) as read_count,
      (SELECT COUNT(*) FROM fetch_stats) as stats_count
  `).get();

  console.log(chalk.bold(`\n🧹 数据清理${dryRun ? ' (预览模式)' : ''}\n`));
  console.log(chalk.gray(`清理规则: 已读超过${staleDays}天的文章 ${abnormalOnly ? '│ 仅清理异常源' : '│ 异常源+已停止更新源'}`));
  console.log();

  console.log(chalk.bold('清理前数据量:'));
  console.log(`  订阅源: ${beforeStats.feed_count}`);
  console.log(`  文章总数: ${beforeStats.article_count}`);
  console.log(`  已读文章: ${beforeStats.read_count}`);
  console.log(`  抓取统计: ${beforeStats.stats_count}`);
  console.log();

  const thresholdFailures = 3;
  const staleFeedDays = 60;
  const feedsToRemove = [];

  const feeds = db.prepare('SELECT * FROM feeds').all();
  for (const feed of feeds) {
    const recentStats = db.prepare(`
      SELECT * FROM fetch_stats
      WHERE feed_id = ?
      ORDER BY fetched_at DESC
      LIMIT 10
    `).all(feed.id);

    let consecutiveFailures = 0;
    for (const stat of recentStats) {
      if (stat.success === 0) {
        consecutiveFailures++;
      } else {
        break;
      }
    }

    const latestArticle = db.prepare(`
      SELECT published FROM articles
      WHERE feed_id = ?
      ORDER BY published DESC
      LIMIT 1
    `).get(feed.id);

    let daysSinceLastArticle = null;
    if (latestArticle && latestArticle.published) {
      try {
        const pubDate = new Date(latestArticle.published);
        daysSinceLastArticle = Math.floor((new Date() - pubDate) / (1000 * 60 * 60 * 24));
      } catch (e) {}
    }

    let reason = null;
    if (consecutiveFailures >= thresholdFailures) {
      reason = `连续${consecutiveFailures}次抓取失败`;
    } else if (!abnormalOnly && daysSinceLastArticle !== null && daysSinceLastArticle > staleFeedDays) {
      reason = `${daysSinceLastArticle}天无更新`;
    }

    if (reason) {
      feedsToRemove.push({ ...feed, reason });
    }
  }

  const oldArticles = db.prepare(`
    SELECT a.*, f.title as feed_title
    FROM articles a
    JOIN feeds f ON f.id = a.feed_id
    WHERE a.read = 1 AND a.created_at < datetime('now', ?)
    ORDER BY a.created_at ASC
  `).all(`-${staleDays} days`);

  console.log(chalk.bold(`📋 将删除的订阅源 (${feedsToRemove.length} 个):`));
  if (feedsToRemove.length === 0) {
    console.log(chalk.gray('  无'));
  } else {
    for (const feed of feedsToRemove) {
      console.log(`  ${chalk.red(`[${feed.id}]`)} ${feed.title || feed.url}`);
      console.log(`    ${chalk.yellow(`原因: ${feed.reason}`)}`);
    }
  }
  console.log();

  console.log(chalk.bold(`📋 将删除的已读文章 (${oldArticles.length} 篇):`));
  if (oldArticles.length === 0) {
    console.log(chalk.gray('  无'));
  } else {
    for (let i = 0; i < Math.min(10, oldArticles.length); i++) {
      const art = oldArticles[i];
      console.log(`  ${chalk.gray(`[${art.id}]`)} ${art.title} ${chalk.gray(`(${art.feed_title})`)}`);
    }
    if (oldArticles.length > 10) {
      console.log(chalk.gray(`  ... 还有 ${oldArticles.length - 10} 篇`));
    }
  }
  console.log();

  if (dryRun) {
    console.log(chalk.cyan('📌 预览模式，未实际删除。移除 --dry-run 参数执行清理。'));
    console.log();
    return;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  rl.question(chalk.yellow(`确认删除以上 ${feedsToRemove.length} 个订阅源和 ${oldArticles.length} 篇文章吗？(y/N): `), (answer) => {
    rl.close();

    if (answer.toLowerCase() !== 'y' && answer.toLowerCase() !== 'yes') {
      console.log(chalk.gray('已取消操作'));
      console.log();
      return;
    }

    const deleteStmt = db.prepare('DELETE FROM feeds WHERE id = ?');
    const tx = db.transaction((ids) => {
      for (const id of ids) deleteStmt.run(id);
    });

    tx(feedsToRemove.map(f => f.id));

    if (oldArticles.length > 0) {
      db.prepare(`
        DELETE FROM articles
        WHERE read = 1 AND created_at < datetime('now', ?)
      `).run(`-${staleDays} days`);
    }

    db.prepare("DELETE FROM fetch_stats WHERE fetched_at < datetime('now', '-90 days')").run();

    const afterStats = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM feeds) as feed_count,
        (SELECT COUNT(*) FROM articles) as article_count,
        (SELECT COUNT(*) FROM articles WHERE read = 1) as read_count,
        (SELECT COUNT(*) FROM fetch_stats) as stats_count
    `).get();

    console.log();
    console.log(chalk.bold(`✅ 清理完成!`));
    console.log();
    console.log(chalk.bold('数据量对比:'));
    console.log(`  订阅源: ${beforeStats.feed_count} → ${afterStats.feed_count} ${chalk.red(`(-${beforeStats.feed_count - afterStats.feed_count})`)}`);
    console.log(`  文章总数: ${beforeStats.article_count} → ${afterStats.article_count} ${chalk.red(`(-${beforeStats.article_count - afterStats.article_count})`)}`);
    console.log(`  已读文章: ${beforeStats.read_count} → ${afterStats.read_count} ${chalk.red(`(-${beforeStats.read_count - afterStats.read_count})`)}`);
    console.log(`  抓取统计: ${beforeStats.stats_count} → ${afterStats.stats_count} ${chalk.red(`(-${beforeStats.stats_count - afterStats.stats_count})`)}`);
    console.log();

    const freedArticles = beforeStats.article_count - afterStats.article_count;
    const freedFeeds = beforeStats.feed_count - afterStats.feed_count;
    console.log(chalk.green(`共释放 ${freedFeeds} 个订阅源和 ${freedArticles} 篇文章的存储空间`));
    console.log();
  });
}

function cmdProfileCreate(name) {
  if (!name) {
    console.error(chalk.red('请提供档案名称'));
    return;
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    console.error(chalk.red('档案名称只能包含字母、数字、下划线和连字符'));
    return;
  }

  const profileDB = path.join(PROFILES_DIR, `${name}.db`);
  if (fs.existsSync(profileDB)) {
    console.error(chalk.yellow(`档案 "${name}" 已存在`));
    return;
  }

  if (!fs.existsSync(PROFILES_DIR)) {
    fs.mkdirSync(PROFILES_DIR, { recursive: true });
  }

  const tempDb = new Database(profileDB);
  tempDb.pragma('journal_mode = WAL');
  tempDb.pragma('foreign_keys = ON');
  tempDb.exec(`
    CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT UNIQUE NOT NULL,
      title TEXT,
      feed_type TEXT,
      etag TEXT,
      last_modified TEXT,
      last_fetched TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      author TEXT,
      published TEXT,
      summary TEXT,
      link TEXT,
      content TEXT,
      categories TEXT,
      read INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      hidden INTEGER DEFAULT 0,
      uid TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (feed_id) REFERENCES feeds(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      action TEXT NOT NULL,
      feed_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (feed_id) REFERENCES feeds(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS read_later (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL UNIQUE,
      priority INTEGER DEFAULT 3,
      added_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reading_progress (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL UNIQUE,
      read_percent INTEGER DEFAULT 0,
      last_position INTEGER DEFAULT 0,
      total_length INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS fetch_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id INTEGER NOT NULL,
      success INTEGER DEFAULT 1,
      response_time INTEGER DEFAULT 0,
      error_message TEXT,
      fetched_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (feed_id) REFERENCES feeds(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reading_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      article_id INTEGER NOT NULL,
      read_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE
    );
  `);
  tempDb.close();

  console.log(chalk.green(`✓ 已创建档案 "${name}"`));
  console.log(chalk.gray(`使用 profile switch ${name} 切换到该档案`));
}

function cmdProfileSwitch(name) {
  if (!name) {
    console.error(chalk.red('请提供档案名称'));
    return;
  }

  if (name !== 'default') {
    const profileDB = path.join(PROFILES_DIR, `${name}.db`);
    if (!fs.existsSync(profileDB)) {
      console.error(chalk.yellow(`档案 "${name}" 不存在，请先使用 profile create 创建`));
      return;
    }
  }

  setCurrentProfile(name);
  console.log(chalk.green(`✓ 已切换到档案 "${name}"`));
}

function cmdProfileList() {
  const current = getCurrentProfile();
  const profiles = [{ name: 'default', path: path.join(__dirname, 'rssreader.db') }];

  if (fs.existsSync(PROFILES_DIR)) {
    const files = fs.readdirSync(PROFILES_DIR).filter(f => f.endsWith('.db'));
    for (const file of files) {
      const name = file.replace(/\.db$/, '');
      profiles.push({ name, path: path.join(PROFILES_DIR, file) });
    }
  }

  console.log(chalk.bold(`\n👤 阅读档案列表\n`));
  for (const p of profiles) {
    const marker = p.name === current ? chalk.cyan('●') : ' ';
    const currentMark = p.name === current ? chalk.cyan(' (当前)') : '';
    
    let stats = null;
    try {
      const tempDb = new Database(p.path, { readonly: true });
      stats = tempDb.prepare(`
        SELECT
          (SELECT COUNT(*) FROM feeds) as feed_count,
          (SELECT COUNT(*) FROM articles) as article_count,
          (SELECT COUNT(*) FROM articles WHERE read = 1) as read_count,
          (SELECT COUNT(*) FROM articles WHERE starred = 1) as starred_count
      `).get();
      tempDb.close();
    } catch (e) {}

    const statStr = stats 
      ? chalk.gray(`(${stats.feed_count}个源, ${stats.article_count}篇文章, 已读${stats.read_count}, 星标${stats.starred_count})`)
      : chalk.gray('(无法读取)');

    console.log(`  ${marker} ${chalk.white(p.name)}${currentMark} ${statStr}`);
  }
  console.log();
}

function cmdProfileExport(name, filePath) {
  const exportName = name || getCurrentProfile();
  const exportPath = exportName === 'default'
    ? path.join(__dirname, 'rssreader.db')
    : path.join(PROFILES_DIR, `${exportName}.db`);

  if (!fs.existsSync(exportPath)) {
    console.error(chalk.yellow(`档案 "${exportName}" 不存在`));
    return;
  }

  const outPath = filePath || path.join(__dirname, `${exportName}-profile-export.db`);
  fs.copyFileSync(exportPath, outPath);
  console.log(chalk.green(`✓ 档案 "${exportName}" 已导出到 ${outPath}`));
}

function cmdSyncExport(filePath) {
  const feeds = db.prepare('SELECT * FROM feeds').all();
  const rules = db.prepare(`
    SELECT r.*, f.url as feed_url
    FROM rules r
    LEFT JOIN feeds f ON f.id = r.feed_id
  `).all();

  const data = {
    version: '1.0',
    exportedAt: new Date().toISOString(),
    profile: getCurrentProfile(),
    feeds: feeds.map(f => ({
      url: f.url,
      title: f.title,
      feed_type: f.feed_type
    })),
    rules: rules.map(r => ({
      rule_type: r.rule_type,
      pattern: r.pattern,
      action: r.action,
      feed_url: r.feed_url || null
    }))
  };

  const outPath = filePath || path.join(__dirname, `rss-sync-${Date.now()}.json`);
  fs.writeFileSync(outPath, JSON.stringify(data, null, 2), 'utf-8');

  console.log(chalk.green(`\n✓ 同步数据已导出到 ${outPath}`));
  console.log();
  console.log(chalk.bold('导出内容:'));
  console.log(`  订阅源: ${feeds.length} 个`);
  console.log(`  过滤规则: ${rules.length} 条`);
  console.log();
  console.log(chalk.gray('分享此文件给其他人，他们可以使用 sync import 导入'));
  console.log();
}

function cmdSyncImport(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    console.error(chalk.red('请提供有效的JSON文件路径'));
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (e) {
    console.error(chalk.red(`JSON解析失败: ${e.message}`));
    return;
  }

  if (!data.feeds || !Array.isArray(data.feeds)) {
    console.error(chalk.red('无效的同步文件格式'));
    return;
  }

  console.log(chalk.bold(`\n📥 导入同步数据\n`));
  console.log(chalk.gray(`导出时间: ${data.exportedAt || '未知'}`));
  console.log(chalk.gray(`来源档案: ${data.profile || '未知'}`));
  console.log();

  let addedFeeds = 0;
  let skippedFeeds = 0;
  const feedUrlMap = {};

  for (const feed of data.feeds) {
    try {
      const result = db.prepare('INSERT OR IGNORE INTO feeds (url, title, feed_type) VALUES (?, ?, ?)')
        .run(feed.url, feed.title || null, feed.feed_type || null);
      if (result.changes > 0) {
        addedFeeds++;
        console.log(chalk.green(`  ✓ 添加订阅: ${feed.title || feed.url}`));
      } else {
        skippedFeeds++;
        console.log(chalk.gray(`  - 已存在: ${feed.title || feed.url}`));
      }
      const feedRow = db.prepare('SELECT id FROM feeds WHERE url = ?').get(feed.url);
      if (feedRow) {
        feedUrlMap[feed.url] = feedRow.id;
      }
    } catch (e) {
      console.log(chalk.red(`  ✗ 失败: ${feed.url} - ${e.message}`));
    }
  }

  let addedRules = 0;
  let skippedRules = 0;

  if (data.rules && Array.isArray(data.rules)) {
    console.log();
    for (const rule of data.rules) {
      try {
        const feedId = rule.feed_url ? feedUrlMap[rule.feed_url] || null : null;
        
        const existing = db.prepare(`
          SELECT id FROM rules 
          WHERE rule_type = ? AND pattern = ? AND action = ? AND COALESCE(feed_id, -1) = COALESCE(?, -1)
        `).get(rule.rule_type, rule.pattern, rule.action, feedId);

        if (existing) {
          skippedRules++;
          console.log(chalk.gray(`  - 规则已存在: ${rule.rule_type} "${rule.pattern}"`));
          continue;
        }

        db.prepare('INSERT INTO rules (rule_type, pattern, action, feed_id) VALUES (?, ?, ?, ?)')
          .run(rule.rule_type, rule.pattern, rule.action, feedId);
        addedRules++;
        console.log(chalk.green(`  ✓ 添加规则: ${rule.rule_type} "${rule.pattern}" → ${rule.action}`));
      } catch (e) {
        console.log(chalk.red(`  ✗ 规则失败: ${e.message}`));
      }
    }
  }

  console.log();
  console.log(chalk.bold('✅ 导入完成!'));
  console.log(`  订阅源: ${addedFeeds} 个新增, ${skippedFeeds} 个已存在`);
  console.log(`  过滤规则: ${addedRules} 条新增, ${skippedRules} 条已存在`);
  console.log();
}

function cmdStats() {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const weekReadCount = db.prepare(`
    SELECT COUNT(*) as count FROM reading_history
    WHERE read_at >= datetime('now', '-7 days')
  `).get().count;

  const monthReadCount = db.prepare(`
    SELECT COUNT(*) as count FROM reading_history
    WHERE read_at >= datetime('now', '-30 days')
  `).get().count;

  const dailyAvg = monthReadCount / 30;

  const hourStats = db.prepare(`
    SELECT strftime('%H', read_at) as hour, COUNT(*) as count
    FROM reading_history
    WHERE read_at >= datetime('now', '-30 days')
    GROUP BY hour
    ORDER BY count DESC
    LIMIT 5
  `).all();

  const categoryStats = db.prepare(`
    SELECT a.categories
    FROM reading_history rh
    JOIN articles a ON a.id = rh.article_id
    WHERE rh.read_at >= datetime('now', '-30 days')
  `).all();

  const wordCount = {};
  for (const row of categoryStats) {
    let cats = [];
    try {
      cats = JSON.parse(row.categories || '[]');
    } catch (e) {
      continue;
    }
    for (const cat of cats) {
      const words = cat.split(/[\s,，、/]+/).filter(w => w.length >= 2);
      for (const word of words) {
        const lower = word.toLowerCase();
        wordCount[lower] = (wordCount[lower] || 0) + 1;
      }
    }
  }

  const topWords = Object.entries(wordCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20);

  const totalStats = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM articles) as total_articles,
      (SELECT COUNT(*) FROM articles WHERE read = 1) as total_read,
      (SELECT COUNT(*) FROM articles WHERE starred = 1) as total_starred,
      (SELECT COUNT(*) FROM feeds) as total_feeds
  `).get();

  const weeklyProgress = [];
  for (let i = 6; i >= 0; i--) {
    const date = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
    const dateStr = date.toISOString().split('T')[0];
    const count = db.prepare(`
      SELECT COUNT(*) as count FROM reading_history
      WHERE date(read_at) = ?
    `).get(dateStr).count;
    weeklyProgress.push({ date: dateStr, count, weekday: ['日', '一', '二', '三', '四', '五', '六'][date.getDay()] });
  }

  console.log(chalk.bold(`\n📊 阅读统计\n`));

  console.log(chalk.bold('📈 总体情况:'));
  console.log(`  订阅源: ${totalStats.total_feeds} 个`);
  console.log(`  文章总数: ${totalStats.total_articles} 篇`);
  console.log(`  已读文章: ${totalStats.total_read} 篇`);
  console.log(`  星标文章: ${totalStats.total_starred} 篇`);
  console.log();

  console.log(chalk.bold('📅 近期阅读:'));
  console.log(`  本周阅读: ${chalk.green(weekReadCount)} 篇`);
  console.log(`  本月阅读: ${chalk.green(monthReadCount)} 篇`);
  console.log(`  日均阅读: ${chalk.green(dailyAvg.toFixed(1))} 篇/天`);
  console.log();

  console.log(chalk.bold('📆 本周阅读进度:'));
  const maxCount = Math.max(...weeklyProgress.map(d => d.count), 1);
  for (const day of weeklyProgress) {
    const barLength = Math.round((day.count / maxCount) * 20);
    const bar = '█'.repeat(barLength) + '░'.repeat(20 - barLength);
    console.log(`  ${day.weekday} ${day.date.slice(5)} │ ${bar} ${chalk.green(day.count)} 篇`);
  }
  console.log();

  if (hourStats.length > 0) {
    console.log(chalk.bold('⏰ 最活跃时段 (近30天):'));
    for (const stat of hourStats) {
      const hour = parseInt(stat.hour);
      const timeRange = `${hour}:00-${hour + 1}:00`;
      const barLength = Math.round((stat.count / hourStats[0].count) * 15);
      const bar = '█'.repeat(barLength);
      console.log(`  ${timeRange} │ ${bar} ${chalk.green(stat.count)} 篇`);
    }
    console.log();
  }

  if (topWords.length > 0) {
    console.log(chalk.bold('🏷️  偏好标签词云 (近30天):'));
    const maxWordCount = topWords[0][1];
    const wordCloudLines = [];
    let currentLine = '';
    for (const [word, count] of topWords) {
      const size = Math.round((count / maxWordCount) * 3) + 1;
      const styledWord = size >= 4 ? chalk.bold.magenta(word)
        : size >= 3 ? chalk.magenta(word)
        : size >= 2 ? chalk.cyan(word)
        : chalk.gray(word);
      const wordWithCount = `${styledWord}(${count})`;
      
      if (currentLine.length + wordWithCount.length > 60) {
        wordCloudLines.push(currentLine);
        currentLine = wordWithCount;
      } else {
        currentLine += (currentLine ? '  ' : '') + wordWithCount;
      }
    }
    if (currentLine) wordCloudLines.push(currentLine);
    
    for (const line of wordCloudLines) {
      console.log(`  ${line}`);
    }
    console.log();
  }

  const feedStats = db.prepare(`
    SELECT f.title, COUNT(*) as read_count
    FROM reading_history rh
    JOIN articles a ON a.id = rh.article_id
    JOIN feeds f ON f.id = a.feed_id
    WHERE rh.read_at >= datetime('now', '-30 days')
    GROUP BY f.id
    ORDER BY read_count DESC
    LIMIT 5
  `).all();

  if (feedStats.length > 0) {
    console.log(chalk.bold('📰 最爱订阅源 (近30天):'));
    const maxFeedCount = feedStats[0].read_count;
    for (const feed of feedStats) {
      const barLength = Math.round((feed.read_count / maxFeedCount) * 15);
      const bar = '█'.repeat(barLength);
      console.log(`  ${feed.title} │ ${bar} ${chalk.green(feed.read_count)} 篇`);
    }
    console.log();
  }
}

function cmdSearch(keyword, options) {
  if (!keyword) {
    console.error(chalk.red('请提供搜索关键词'));
    process.exit(1);
  }

  let query = `
    SELECT a.*, f.title as feed_title
    FROM articles a
    JOIN feeds f ON a.feed_id = f.id
    WHERE a.hidden = 0
  `;
  const params = [];

  query += ' AND (a.title LIKE ? OR a.summary LIKE ? OR a.author LIKE ?)';
  const likeKw = `%${keyword}%`;
  params.push(likeKw, likeKw, likeKw);

  if (options.feed) {
    query += ' AND f.title LIKE ?';
    params.push(`%${options.feed}%`);
  }

  if (options.from) {
    query += ' AND a.published >= ?';
    params.push(options.from);
  }

  if (options.to) {
    query += ' AND a.published <= ?';
    params.push(options.to);
  }

  query += ' ORDER BY a.published DESC, a.id DESC';

  const articles = db.prepare(query).all(...params);

  if (articles.length === 0) {
    console.log(chalk.gray('未找到匹配的文章'));
    return;
  }

  console.log(chalk.bold(`\n🔍 搜索结果 (${articles.length} 条)\n`));
  for (const art of articles) {
    const readMark = art.read ? chalk.gray('●') : chalk.green('●');
    const starMark = art.starred ? chalk.yellow('⭐') : ' ';
    const dateStr = art.published ? new Date(art.published).toLocaleDateString('zh-CN') : '';
    console.log(`  ${readMark}${starMark} ${chalk.cyan(`[${art.id}]`)} ${chalk.gray(art.feed_title)} │ ${chalk.white(art.title)} ${chalk.gray(dateStr)}`);
  }
  console.log();
}

function extractMeaningfulSentences(text, count) {
  if (!text) return [];
  const plain = stripHtml(text);
  const sentenceEnders = /[。！？.!?]+/g;
  let sentences = [];
  let lastIndex = 0;
  let match;

  while ((match = sentenceEnders.exec(plain)) !== null) {
    const sentence = plain.substring(lastIndex, match.index + match[0].length).trim();
    lastIndex = match.index + match[0].length;

    if (sentence.length < 10) continue;
    if (/^https?:\/\//i.test(sentence)) continue;
    if (/^[a-z]+:\/\/$/i.test(sentence.trim())) continue;
    if (sentence.replace(/\s/g, '').length < 8) continue;

    sentences.push(sentence);
  }

  const remaining = plain.substring(lastIndex).trim();
  if (remaining.length >= 15 && !/^https?:\/\//i.test(remaining)) {
    sentences.push(remaining);
  }

  return sentences.slice(0, count);
}

function cmdSummarize(articleId, isDaily) {
  if (isDaily) {
    generateDailySummary();
    return;
  }

  if (!articleId) {
    console.error(chalk.red('请提供文章ID或使用 --daily 生成日报'));
    process.exit(1);
  }

  const article = db.prepare(`
    SELECT a.*, f.title as feed_title
    FROM articles a
    JOIN feeds f ON a.feed_id = f.id
    WHERE a.id = ? AND a.hidden = 0
  `).get(parseInt(articleId));

  if (!article) {
    console.error(chalk.yellow('未找到该文章'));
    return;
  }

  const content = article.content || article.summary || '';
  const sentences = extractMeaningfulSentences(content, 3);

  console.log(chalk.bold(`\n📝 文章摘要\n`));
  console.log(chalk.cyan(`标题: ${article.title}`));
  console.log(chalk.gray(`来源: ${article.feed_title} | 作者: ${article.author || '未知'}`));
  console.log(chalk.gray('─'.repeat(50)));
  sentences.forEach((s, i) => {
    console.log(chalk.white(`${i + 1}. ${s}`));
  });
  console.log();
}

function generateDailySummary() {
  const feeds = db.prepare('SELECT * FROM feeds').all();
  const today = new Date().toISOString().split('T')[0];

  let md = `# 📰 RSS 日报 - ${today}\n\n`;

  for (const feed of feeds) {
    const article = db.prepare(`
      SELECT * FROM articles
      WHERE feed_id = ? AND hidden = 0
      ORDER BY published DESC
      LIMIT 1
    `).get(feed.id);

    md += `## ${feed.title || feed.url}\n\n`;

    if (article) {
      md += `### ${article.title}\n\n`;
      md += `- **作者**: ${article.author || '未知'}\n`;
      md += `- **发布时间**: ${article.published || '未知'}\n`;
      md += `- **链接**: ${article.link || '无'}\n\n`;

      const content = article.content || article.summary || '';
      const sentences = extractMeaningfulSentences(content, 3);
      if (sentences.length > 0) {
        md += '**摘要**:\n\n';
        sentences.forEach(s => {
          md += `> ${s}\n\n`;
        });
      }
    } else {
      md += `*暂无文章*\n\n`;
    }

    md += '---\n\n';
  }

  const stats = db.prepare(`
    SELECT COUNT(*) as total,
      SUM(CASE WHEN read = 0 AND hidden = 0 THEN 1 ELSE 0 END) as unread,
      SUM(CASE WHEN starred = 1 THEN 1 ELSE 0 END) as starred
    FROM articles
  `).get();

  md += `## 统计\n\n`;
  md += `- 总文章数: ${stats.total}\n`;
  md += `- 未读: ${stats.unread || 0}\n`;
  md += `- 星标: ${stats.starred || 0}\n`;

  const outPath = path.join(__dirname, `daily-report-${today}.md`);
  fs.writeFileSync(outPath, md, 'utf-8');
  console.log(chalk.green(`\n✓ 日报已生成: ${outPath}\n`));
  console.log(md);
}

function cmdSchedule(interval) {
  if (!interval) {
    const current = getConfigValue('scheduleInterval');
    if (current) {
      console.log(chalk.cyan(`当前自动抓取间隔: ${current} 分钟`));
    } else {
      console.log(chalk.gray('未设置自动抓取间隔'));
    }
    return;
  }

  const mins = parseInt(interval);
  if (isNaN(mins) || mins < 1) {
    console.error(chalk.red('间隔必须为正整数(分钟)'));
    return;
  }

  setConfigValue('scheduleInterval', String(mins));
  console.log(chalk.green(`✓ 自动抓取间隔已设置为 ${mins} 分钟`));
  console.log(chalk.gray('提示: 使用 schedule start 启动定时抓取'));
}

function cmdScheduleStart() {
  const interval = parseInt(getConfigValue('scheduleInterval') || '30');
  console.log(chalk.cyan(`⏰ 启动定时抓取，间隔 ${interval} 分钟`));
  console.log(chalk.gray('按 Ctrl+C 停止\n'));

  const doFetch = async () => {
    console.log(chalk.gray(`[${new Date().toLocaleString('zh-CN')}] 开始抓取...`));
    await cmdFetch();
    console.log(chalk.gray(`下次抓取: ${interval} 分钟后\n`));
  };

  doFetch();
  const timer = setInterval(doFetch, interval * 60 * 1000);

  process.on('SIGINT', () => {
    clearInterval(timer);
    console.log(chalk.yellow('\n定时抓取已停止'));
    process.exit(0);
  });
}

function exportUnreadMarkdown() {
  const articles = db.prepare(`
    SELECT a.*, f.title as feed_title
    FROM articles a
    JOIN feeds f ON a.feed_id = f.id
    WHERE a.read = 0 AND a.hidden = 0
    ORDER BY f.title, a.published DESC
  `).all();

  if (articles.length === 0) return;

  const today = new Date().toISOString().split('T')[0];
  let md = `# 未读文章 - ${today}\n\n`;

  let currentFeed = '';
  for (const art of articles) {
    if (art.feed_title !== currentFeed) {
      currentFeed = art.feed_title;
      md += `## ${currentFeed}\n\n`;
    }

    md += `- **${art.title}**`;
    if (art.author) md += ` - ${art.author}`;
    md += ` (${art.published || '未知日期'})`;
    if (art.link) md += ` [链接](${art.link})`;
    md += '\n';
  }

  const outPath = path.join(__dirname, `unread-${today}.md`);
  fs.writeFileSync(outPath, md, 'utf-8');
  console.log(chalk.gray(`\n📄 未读文章列表已导出: ${outPath}`));
}

function printHelp() {
  console.log(chalk.bold(`
📖 RSS/Atom Feed 聚合阅读 CLI

用法:
  node rssreader.js <command> [options]

订阅管理:
  add <URL>              添加RSS/Atom订阅源
  remove <ID|URL>        删除订阅源
  list                   列出所有订阅源
  import <opml文件>       从OPML文件导入订阅
  export <opml文件>       导出订阅为OPML文件

内容抓取:
  fetch                  拉取所有订阅源最新内容

阅读界面:
  articles [unread|starred]  列出文章(可选: 未读/星标)
  read <ID>              阅读文章详情
  mark read <ID|all>     标记已读
  mark unread <ID>       标记未读
  star <ID>              添加星标
  unstar <ID>            取消星标

智能过滤:
  rule add <type> <pattern> <action> [feedId]  添加规则
    type: keyword|author|regex
    action: highlight(高亮星标)|silence(静默隐藏)
  rule remove <ID>       删除规则
  rule list              列出所有规则

摘要生成:
  summarize <ID>         生成文章摘要
  summarize --daily      生成日报摘要(Markdown)

搜索检索:
  search <关键词> [--feed <源名>] [--from <日期>] [--to <日期>]

定时与通知:
  schedule [分钟]        设置/查看自动抓取间隔
  schedule start         启动定时抓取

阅读进度与稍后读:
  readlater add <ID> [优先级]  添加文章到稍后读队列 (优先级1-5, 1=最高)
  readlater remove <ID>        从稍后读队列移除
  readlater list               按优先级列出稍后读队列
  today                        今日推荐阅读 (稍后读+星标, 时间衰减排序)

订阅源健康管理:
  health                       检查所有订阅源健康状态
  prune [--dry-run] [--days N] [--abnormal-only]
                               清理异常源和旧文章
                               --dry-run: 预览模式
                               --days N: 已读文章保留天数(默认30)
                               --abnormal-only: 仅清理异常源

多用户与数据同步:
  profile create <名称>        创建新的阅读档案
  profile switch <名称>        切换到指定档案
  profile list                 列出所有档案及统计
  profile export [名称] [路径] 导出档案数据库
  sync export [路径]           导出订阅和规则为可分享JSON
  sync import <路径>           从JSON导入订阅和规则
  stats                        展示阅读统计报告
`));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    printHelp();
    process.exit(0);
  }

  const profile = getCurrentProfile();
  initProfileDB(profile);
  initDB();

  const command = args[0];

  switch (command) {
    case 'add':
      cmdAdd(args[1]);
      break;

    case 'remove':
    case 'rm':
      cmdRemove(args[1]);
      break;

    case 'list':
    case 'ls':
      cmdList();
      break;

    case 'import':
      cmdImportOpml(args[1]);
      break;

    case 'export':
      cmdExportOpml(args[1]);
      break;

    case 'fetch':
      await cmdFetch();
      break;

    case 'articles':
    case 'unread':
    case 'starred':
      cmdArticles(args[1] || (command === 'unread' ? 'unread' : command === 'starred' ? 'starred' : 'all'));
      break;

    case 'read':
      cmdRead(args[1]);
      break;

    case 'mark':
      if (args[1] === 'read') cmdMarkRead(args[2]);
      else if (args[1] === 'unread') cmdMarkUnread(args[2]);
      else console.error(chalk.red('用法: mark read|unread <ID|all>'));
      break;

    case 'star':
      cmdStar(args[1]);
      break;

    case 'unstar':
      cmdUnstar(args[1]);
      break;

    case 'rule':
      if (args[1] === 'add') {
        cmdRuleAdd(args[2], args[3], args[4], args[5]);
      } else if (args[1] === 'remove' || args[1] === 'rm') {
        cmdRuleRemove(args[2]);
      } else if (args[1] === 'list' || args[1] === 'ls') {
        cmdRuleList();
      } else {
        console.error(chalk.red('用法: rule add|remove|list'));
      }
      break;

    case 'summarize':
      if (args.includes('--daily')) {
        cmdSummarize(null, true);
      } else {
        cmdSummarize(args[1], false);
      }
      break;

    case 'search':
      const searchOpts = {};
      for (let i = 2; i < args.length; i++) {
        if (args[i] === '--feed' && args[i + 1]) searchOpts.feed = args[++i];
        if (args[i] === '--from' && args[i + 1]) searchOpts.from = args[++i];
        if (args[i] === '--to' && args[i + 1]) searchOpts.to = args[++i];
      }
      cmdSearch(args[1], searchOpts);
      break;

    case 'schedule':
      if (args[1] === 'start') {
        cmdScheduleStart();
      } else {
        cmdSchedule(args[1]);
      }
      break;

    case 'readlater':
      if (args[1] === 'add') {
        cmdReadLaterAdd(args[2], args[3]);
      } else if (args[1] === 'remove' || args[1] === 'rm') {
        cmdReadLaterRemove(args[2]);
      } else if (args[1] === 'list' || args[1] === 'ls' || args[1] === undefined) {
        cmdReadLaterList();
      } else {
        console.error(chalk.red('用法: readlater add|remove|list'));
      }
      break;

    case 'today':
      cmdToday();
      break;

    case 'health':
      cmdHealth();
      break;

    case 'prune':
      const pruneOpts = {};
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--dry-run') pruneOpts.dryRun = true;
        if (args[i] === '--days' && args[i + 1]) pruneOpts.days = args[++i];
        if (args[i] === '--abnormal-only') pruneOpts.abnormalOnly = true;
      }
      cmdPrune(pruneOpts);
      break;

    case 'profile':
      if (args[1] === 'create') {
        cmdProfileCreate(args[2]);
      } else if (args[1] === 'switch') {
        cmdProfileSwitch(args[2]);
      } else if (args[1] === 'list' || args[1] === 'ls' || args[1] === undefined) {
        cmdProfileList();
      } else if (args[1] === 'export') {
        cmdProfileExport(args[2], args[3]);
      } else {
        console.error(chalk.red('用法: profile create|switch|list|export'));
      }
      break;

    case 'sync':
      if (args[1] === 'export') {
        cmdSyncExport(args[2]);
      } else if (args[1] === 'import') {
        cmdSyncImport(args[2]);
      } else {
        console.error(chalk.red('用法: sync export|import'));
      }
      break;

    case 'stats':
      cmdStats();
      break;

    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;

    default:
      console.error(chalk.red(`未知命令: ${command}`));
      printHelp();
      process.exit(1);
  }
}

main().catch(err => {
  console.error(chalk.red(`错误: ${err.message}`));
  process.exit(1);
});
