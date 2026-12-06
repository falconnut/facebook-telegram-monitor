import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { postAgeHours } from "./recency.mjs";
import { allPostIds, mergePosts, postWasSeen } from "./post-identity.mjs";

const PAGE_URL = process.env.FB_PAGE_URL
  || "https://www.facebook.com/people/Golfclub-by-benz/100083124501694/";
const targets = [{
  name: "Golfclub by benz",
  urls: [
    PAGE_URL,
    "https://www.facebook.com/profile.php?id=100083124501694&sk=posts",
    `${PAGE_URL.replace(/\/$/, "")}/posts/`,
  ],
  statePath: process.env.STATE_PATH || "data/state.json",
  debugPrefix: "debug-facebook-source",
}];

const profileUrl = process.env.FB_TONG_PROFILE_URL?.replace(/\/$/, "");
if (profileUrl) {
  targets.push({
    name: "Tong KatatichodGolf",
    urls: [profileUrl, `${profileUrl}/posts/`],
    statePath: "data/state-tong.json",
    debugPrefix: "debug-facebook-tong-source",
  });
}
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const BROWSER_CHANNEL = process.env.BROWSER_CHANNEL;
const DRY_RUN = process.env.DRY_RUN === "1";
const TEST_NOTIFICATION = process.env.TEST_NOTIFICATION === "1";
const MAX_SEEN = 5_000;
const configuredMaxAge = Number(process.env.MAX_POST_AGE_HOURS || 24);
const MAX_POST_AGE_HOURS = Number.isFinite(configuredMaxAge) && configuredMaxAge > 0
  ? configuredMaxAge
  : 24;

function normalizeSpace(value) {
  return value.replace(/\s+/g, " ").trim();
}

function normalizePostUrl(rawUrl) {
  const url = new URL(rawUrl, "https://www.facebook.com");
  const storyId = url.searchParams.get("story_fbid");
  const pageId = url.searchParams.get("id");

  if (storyId) {
    const normalized = new URL("https://www.facebook.com/permalink.php");
    normalized.searchParams.set("story_fbid", storyId);
    if (pageId) normalized.searchParams.set("id", pageId);
    return normalized.toString();
  }

  const postMatch = url.pathname.match(/\/(?:posts|videos)\/([^/?]+)/);
  if (postMatch) {
    return `https://www.facebook.com${url.pathname.replace(/\/$/, "")}`;
  }

  return `${url.origin}${url.pathname}`;
}

function postIdFromUrl(url) {
  const parsed = new URL(url);
  return parsed.searchParams.get("story_fbid")
    || parsed.pathname.match(/\/(?:posts|videos)\/([^/?]+)/)?.[1]
    || url;
}

async function loadState(statePath) {
  try {
    const parsed = JSON.parse(await readFile(statePath, "utf8"));
    return {
      seen: Array.isArray(parsed.seen) ? parsed.seen : [],
      updatedAt: parsed.updatedAt || null,
    };
  } catch (error) {
    if (error.code === "ENOENT") return { seen: [], updatedAt: null };
    throw error;
  }
}

async function saveState(statePath, state) {
  const output = {
    seen: [...new Set(state.seen)].slice(0, MAX_SEEN),
    updatedAt: new Date().toISOString(),
  };
  await writeFile(statePath, `${JSON.stringify(output, null, 2)}\n`, "utf8");
}

async function collectPosts(pageUrl, debugPath, onPosts) {
  const browser = await chromium.launch({
    headless: true,
    ...(BROWSER_CHANNEL ? { channel: BROWSER_CHANNEL } : {}),
  });
  const context = await browser.newContext({
    locale: "th-TH",
    timezoneId: "Asia/Bangkok",
    viewport: { width: 1_280, height: 2_000 },
  });
  const page = await context.newPage();

  try {
    await page.goto(pageUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    await page.keyboard.press("Escape").catch(() => {});
    const closeButton = page.getByRole("button", { name: /^(Close|ปิด)$/ }).first();
    if (await closeButton.isVisible().catch(() => false)) {
      await closeButton.click().catch(() => {});
    }

    await page.waitForTimeout(1_500);
    const collected = [];
    async function capture() {
      const posts = await readVisiblePosts(page);
      collected.push(...posts);
      await onPosts(posts);
    }
    await capture();
    for (let index = 0; index < 8; index += 1) {
      await page.mouse.wheel(0, 1_200);
      await page.waitForTimeout(500);
      await capture();
    }

    const posts = mergePosts(collected);
    if (posts.length === 0) {
      await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
    }
    return posts;
  } catch (error) {
    await page.screenshot({ path: debugPath, fullPage: true }).catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
}

async function readVisiblePosts(page) {
    const articles = await page.locator('[role="article"]').evaluateAll((nodes) => (
      nodes.map((article) => {
        const anchors = [...article.querySelectorAll("a[href]")];
        const permalink = anchors.find((anchor) => {
          const href = anchor.getAttribute("href") || "";
          return href.includes("permalink.php")
            || href.includes("story_fbid=")
            || href.includes("/posts/")
            || href.includes("/videos/");
        });

        if (!permalink) return null;
        const text = article.innerText || article.textContent || "";
        const timeNode = permalink.querySelector("abbr") || permalink;
        const timeText = timeNode.getAttribute("aria-label")
          || permalink.getAttribute("aria-label")
          || timeNode.getAttribute("title")
          || timeNode.textContent?.trim()
          || "";
        const unixSeconds = Number(
          timeNode.getAttribute("data-utime") || permalink.getAttribute("data-utime"),
        );
        const publishedAtMs = Number.isFinite(unixSeconds) && unixSeconds > 0
          ? unixSeconds * 1_000
          : null;
        const canonicalId = anchors.map((anchor) => anchor.getAttribute("href") || "")
          .map((href) => href.match(/[?&]set=pcb\.(\d+)/)?.[1]
            || href.match(/\/(?:posts|videos)\/(\d+)/)?.[1])
          .find(Boolean);
        return { href: permalink.href, text, timeText, publishedAtMs, canonicalId };
      }).filter(Boolean)
    ));

    const unique = new Map();
    for (const article of articles) {
      const url = normalizePostUrl(article.href);
      const urlId = postIdFromUrl(url);
      const ids = [...new Set([article.canonicalId, urlId].filter(Boolean))];
      const id = ids[0];
      const text = normalizeSpace(article.text)
        .replace(/\b(?:Like|Comment|Send message|See more)\b/gi, "")
        .trim();
      if (!unique.has(id) && text) {
        unique.set(id, {
          id,
          ids,
          url,
          timeText: normalizeSpace(article.timeText),
          publishedAtMs: article.publishedAtMs,
          text: text.slice(0, 2_500),
        });
      }
    }

    return [...unique.values()];
}

async function collectPostsWithRetry({ name, urls, debugPrefix }, onPosts, maxAttemptsPerUrl = 2) {
  let lastError = new Error("No Facebook posts with permanent links were found");
  const collected = [];
  let pending = urls.map((pageUrl, index) => ({ pageUrl, index }));

  for (let attempt = 1; attempt <= maxAttemptsPerUrl && pending.length > 0; attempt += 1) {
    const retry = [];
    for (const source of pending) {
      try {
        const posts = await collectPosts(
          source.pageUrl,
          `${debugPrefix}-${source.index + 1}-attempt-${attempt}.png`,
          onPosts,
        );
        if (posts.length > 0) {
          collected.push(...posts);
          console.log(
            `${name}: Facebook source ${source.index + 1}/${urls.length} returned ${posts.length} posts${attempt > 1 ? ` on attempt ${attempt}` : ""}.`,
          );
          continue;
        }
        lastError = new Error("No Facebook posts with permanent links were found");
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      retry.push(source);
      console.warn(
        `${name}: Facebook source ${source.index + 1}/${urls.length} attempt ${attempt}/${maxAttemptsPerUrl} failed (${source.pageUrl}): ${lastError.message}`,
      );
    }

    pending = retry;
    if (pending.length > 0 && attempt < maxAttemptsPerUrl) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }

  if (collected.length === 0) throw lastError;

  const posts = mergePosts(collected);
  console.log(
    `${name}: Collected ${posts.length} unique posts from ${urls.length - pending.length}/${urls.length} Facebook sources.`,
  );
  return posts;
}

async function sendTelegramMessage(message) {
  if (DRY_RUN) {
    console.log(`[dry-run] ${message}`);
    return;
  }

  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID secret");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: TELEGRAM_CHAT_ID,
        text: message.slice(0, 4_096),
        disable_web_page_preview: false,
      }),
    },
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Telegram sendMessage failed (${response.status}): ${body.slice(0, 300)}`);
  }
}

async function sendTelegram(post, name) {
  const prefix = post.timeText ? `โพสต์ใหม่ (${post.timeText})` : "โพสต์ใหม่";
  await sendTelegramMessage(`${prefix} จาก ${name}\n\n${post.text}\n\n${post.url}`);
}

async function monitorTarget(target) {
  const { name, statePath } = target;
  const state = await loadState(statePath);
  const seen = new Set(state.seen);
  const added = new Set();
  const attempted = new Set();
  let deliveryError;
  const posts = await collectPostsWithRetry(target, async (batch) => {
    if (TEST_NOTIFICATION || state.seen.length === 0) return;
    for (const post of mergePosts(batch).reverse()) {
      if (!postWasSeen(post, seen)) {
        const age = postAgeHours(post);
        if (age === null) continue;
        if (age <= MAX_POST_AGE_HOURS) {
          if (postWasSeen(post, attempted)) continue;
          for (const id of post.ids) attempted.add(id);
          try {
            await sendTelegram(post, name);
            console.log(`Sent post ${post.id}`);
          } catch (error) {
            deliveryError ??= error;
            continue;
          }
        } else {
          console.log(`Skipped old post ${post.id} (${post.timeText || "timestamp"}).`);
        }
      }
      for (const id of post.ids) {
        if (!seen.has(id)) added.add(id);
        seen.add(id);
      }
    }
  });

  if (TEST_NOTIFICATION) {
    await sendTelegramMessage(
      `✅ ทดสอบระบบสำเร็จ\n\nตรวจสอบ ${name} ได้ตามปกติ\nพบโพสต์ล่าสุด ${posts.length} โพสต์\n\n${posts[0].url}`,
    );
    console.log("Test notification sent to Telegram.");
    return;
  }

  if (state.seen.length === 0) {
    await saveState(statePath, { seen: allPostIds(posts) });
    console.log(`${name}: Baseline created with ${posts.length} posts; no alerts sent.`);
    return;
  }

  if (added.size > 0) await saveState(statePath, { seen: [...added, ...state.seen] });
  for (const post of posts) {
    if (!postWasSeen(post, seen) && postAgeHours(post) === null) {
      console.log(`Will retry post with unknown time: ${post.id}`);
    }
  }
  if (deliveryError) throw deliveryError;
}

const results = await Promise.allSettled(targets.map(monitorTarget));
for (const [index, result] of results.entries()) {
  if (result.status === "rejected") {
    const error = result.reason;
    console.error(`${targets[index].name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
