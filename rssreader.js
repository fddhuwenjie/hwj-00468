#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const Database = require('better-sqlite3');
const { parseStringPromise } = require('xml2js');
const chalk = require('chalk');

const DB_PATH = path.join(__dirname, 'rssreader.db');
const CONFIG_PATH = path.join(__dirname, 'rssreader.json');
const MOCKS_DIR = path.join(__dirname, 'mocks');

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

    CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_uid ON articles(uid);
    CREATE INDEX IF NOT EXISTS idx_articles_feed_id ON articles(feed_id);
    CREATE INDEX IF NOT EXISTS idx_articles_read ON articles(read);
    CREATE INDEX IF NOT EXISTS idx_articles_starred ON articles(starred);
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

async function fetchFeed(feedRow) {
  const url = feedRow.url;
  const mockFile = MOCK_FEED_MAP[url];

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
      return { feed: parsed, newCount, notModified: false };
    }
  }

  try {
    const headers = {};
    if (feedRow.etag) headers['If-None-Match'] = feedRow.etag;
    if (feedRow.last_modified) headers['If-Modified-Since'] = feedRow.last_modified;

    const res = await fetchFromUrl(url);

    if (res.statusCode === 304) {
      return { feed: null, newCount: 0, notModified: true };
    }

    if (res.statusCode !== 200) {
      console.error(chalk.red(`  ✗ ${url}: HTTP ${res.statusCode}`));
      return { feed: null, newCount: 0, notModified: false };
    }

    const parsed = await parseFeedXml(res.body, url);
    const etag = res.headers.etag || null;
    const lastMod = res.headers['last-modified'] || null;

    db.prepare('UPDATE feeds SET etag = ?, last_modified = ?, last_fetched = datetime(\'now\'), title = ? WHERE id = ?')
      .run(etag, lastMod, parsed.title, feedRow.id);

    const newCount = saveArticles(feedRow.id, parsed.articles);
    return { feed: parsed, newCount, notModified: false };
  } catch (err) {
    console.error(chalk.red(`  ✗ ${url}: ${err.message}`));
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

  db.prepare('UPDATE articles SET read = 1 WHERE id = ?').run(article.id);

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

  if (article.content) {
    const text = stripHtml(article.content);
    console.log(text);
  } else if (article.summary) {
    const text = stripHtml(article.summary);
    console.log(text);
  } else {
    console.log(chalk.gray('（无正文内容）'));
  }

  console.log(chalk.gray(`${'='.repeat(60)}\n`));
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
    SELECT a.*, f.title as feed_title
    FROM articles a
    JOIN feeds f ON a.feed_id = f.id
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
    console.log(`  ${readMark}${starMark} ${chalk.cyan(`[${art.id}]`)} ${chalk.gray(`${art.feed_title}`)} │ ${chalk.white(art.title)} ${chalk.gray(dateStr)}`);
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
`));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    printHelp();
    process.exit(0);
  }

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
