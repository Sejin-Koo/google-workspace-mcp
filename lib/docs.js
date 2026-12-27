// google-workspace-mcp / lib/docs.js — Google Docs API v1
import { googleFetch, qs } from "./google_client.js";

const BASE = "https://docs.googleapis.com/v1/documents";

/**
 * 글자가 아닌 문단 요소를 글로 바꾼다 — 사람·날짜·링크 칩, 각주, 그림·수식 자리.
 * 2026-12-27: textRun만 읽어 날짜·담당자 칩이 흔적 없이 빠지던 것을 고침(임시 문서로 재현).
 */
function chipText(pe, footnotes) {
  if (pe.person) {
    const p = pe.person.personProperties || {};
    return p.name && p.email ? `${p.name}<${p.email}>` : p.name || p.email || "[사람]";
  }
  if (pe.dateElement) {
    const d = pe.dateElement.dateElementProperties || {};
    return d.displayText || String(d.timestamp || "").slice(0, 10) || "[날짜]";
  }
  if (pe.richLink) {
    const l = pe.richLink.richLinkProperties || {};
    return l.title && l.uri ? `${l.title}(${l.uri})` : l.title || l.uri || "[링크]";
  }
  if (pe.footnoteReference) {
    const n = pe.footnoteReference.footnoteNumber;
    footnotes[pe.footnoteReference.footnoteId] = n;
    return `[각주 ${n ?? ""}]`;
  }
  if (pe.inlineObjectElement) return "[그림]";
  if (pe.equation) return "[수식 — 글로 읽지 못함]";
  return "";
}

/** 탭(하위 탭 포함)을 화면 순서대로 편다. */
function flattenTabs(tabs, depth = 0) {
  return (tabs || []).flatMap((t) => [{ tab: t, depth }, ...flattenTabs(t.childTabs, depth + 1)]);
}

/** 탭 하나의 본문 + 각주 + 머리글·바닥글 */
function tabText(dt) {
  const refs = {};
  let text = extractText(dt.body, refs);
  const notes = Object.entries(refs).map(([id, n]) => {
    const fn = dt.footnotes?.[id];
    return fn ? `[각주 ${n ?? ""}] ${extractText({ content: fn.content }).trim()}` : null;
  }).filter(Boolean);
  if (notes.length) text += `\n${notes.join("\n")}\n`;
  for (const [label, group] of [["머리글", dt.headers], ["바닥글", dt.footers]]) {
    const parts = [...new Set(Object.values(group || {}).map((h) => extractText({ content: h.content }).trim()).filter(Boolean))];
    if (parts.length) text += `\n[${label}] ${parts.join(" / ")}\n`;
  }
  return text;
}

/** Docs API의 중첩 구조에서 순수 텍스트만 뽑아낸다. */
function extractText(body, footnotes = {}) {
  const out = [];
  const walkElements = (elements) => {
    for (const el of elements || []) {
      if (el.paragraph) {
        for (const pe of el.paragraph.elements || []) {
          if (pe.textRun?.content) out.push(pe.textRun.content);
          else out.push(chipText(pe, footnotes));
        }
      } else if (el.table) {
        for (const row of el.table.tableRows || []) {
          const cells = [];
          for (const cell of row.tableCells || []) {
            const before = out.length;
            walkElements(cell.content);
            cells.push(out.splice(before).join("").replace(/\n+/g, " ").trim());
          }
          out.push(cells.join(" | ") + "\n");
        }
      } else if (el.tableOfContents) {
        walkElements(el.tableOfContents.content);
      }
    }
  };
  walkElements(body?.content);
  return out.join("");
}

export async function docsRead({ document_id, format = "text" }) {
  if (!document_id) throw new Error("document_id는 필수입니다.");
  // ★ includeTabsContent를 주지 않으면 API가 첫 탭만 돌려주고 다른 탭이 있다는 사실도 알리지 않는다(2026-12-27 재현).
  const r = await googleFetch(
    `${BASE}/${encodeURIComponent(document_id)}` + qs({ includeTabsContent: "true" })
  );
  const list = flattenTabs(r.tabs);
  const first = list[0]?.tab?.documentTab || {};
  const base = {
    documentId: r.documentId,
    title: r.title,
    revisionId: r.revisionId,
  };
  const endOf = (body) => body?.content?.[body.content.length - 1]?.endIndex;
  const tabInfo = list.map(({ tab, depth }) => ({
    tabId: tab.tabProperties?.tabId,
    title: tab.tabProperties?.title,
    ...(depth ? { depth } : {}),
    endIndex: endOf(tab.documentTab?.body),
  }));
  if (format === "raw") {
    return {
      ...base,
      body: first.body,
      inlineObjects: first.inlineObjects,
      ...(list.length > 1 ? { tabs: r.tabs, note: `탭이 ${list.length}개입니다. body는 첫 탭이고 전체는 tabs에 있습니다.` } : {}),
    };
  }
  const text =
    list.length > 1
      ? list.map(({ tab }, k) => `[탭 ${k + 1}: ${tab.tabProperties?.title || "(제목 없음)"}]\n${tabText(tab.documentTab || {})}`).join("\n")
      : tabText(first);
  return {
    ...base,
    charCount: text.length,
    // endIndex는 insert_text에서 "문서 맨 끝"을 지정할 때 필요하다(첫 탭 기준).
    endIndex: endOf(first.body),
    ...(list.length > 1
      ? { tabCount: list.length, tabs: tabInfo, note: "insert_text·append_text는 첫 탭에 씁니다. 다른 탭은 batch_update의 location.tabId로 지정하세요." }
      : {}),
    text,
  };
}

export async function docsWrite({
  action,
  document_id,
  title,
  text,
  index,
  find_text,
  replace_text,
  match_case = false,
  requests,
}) {
  if (action === "create") {
    if (!title) throw new Error("create에는 title이 필요합니다.");
    const r = await googleFetch(BASE, { method: "POST", body: { title } });
    const out = {
      action,
      documentId: r.documentId,
      title: r.title,
      url: `https://docs.google.com/document/d/${r.documentId}/edit`,
    };
    // 생성과 동시에 본문을 넣어달라는 요청이면 이어서 삽입한다.
    if (text) {
      await googleFetch(`${BASE}/${encodeURIComponent(r.documentId)}:batchUpdate`, {
        method: "POST",
        body: { requests: [{ insertText: { location: { index: 1 }, text } }] },
      });
      out.insertedChars = text.length;
    }
    return out;
  }

  if (!document_id) throw new Error("document_id는 필수입니다.");
  let reqs;

  if (action === "append_text") {
    if (!text) throw new Error("append_text에는 text가 필요합니다.");
    // endOfSegmentLocation을 쓰면 현재 문서 길이를 몰라도 맨 끝에 붙일 수 있다.
    reqs = [{ insertText: { endOfSegmentLocation: {}, text } }];
  } else if (action === "insert_text") {
    if (!text) throw new Error("insert_text에는 text가 필요합니다.");
    if (index === undefined || index === null)
      throw new Error("insert_text에는 index가 필요합니다(docs_read로 위치 확인, 본문 시작은 1).");
    reqs = [{ insertText: { location: { index }, text } }];
  } else if (action === "replace_text") {
    if (!find_text) throw new Error("replace_text에는 find_text가 필요합니다.");
    reqs = [
      {
        replaceAllText: {
          containsText: { text: find_text, matchCase: !!match_case },
          replaceText: replace_text ?? "",
        },
      },
    ];
  } else if (action === "batch_update") {
    if (!Array.isArray(requests) || requests.length === 0)
      throw new Error("batch_update에는 requests(Docs API batchUpdate 요청 배열)가 필요합니다.");
    reqs = requests;
  } else {
    throw new Error(`알 수 없는 action: ${action}`);
  }

  const r = await googleFetch(`${BASE}/${encodeURIComponent(document_id)}:batchUpdate`, {
    method: "POST",
    body: { requests: reqs },
  });
  return { action, documentId: r.documentId, replies: r.replies };
}
