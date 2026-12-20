import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeNewsTopic,
  confidenceValue,
  normalizeEventEntities,
  normalizeEventDate,
  hasStructuredEventData,
  buildEventFingerprint,
  adaptivePublicationGapSeconds,
  kyruneModelOrder,
  kyruneQuotaBucket,
  formatSingleMediaArticleCaption
} from "../index.mjs";

test("classification follows the event instead of a secondary keyword", () => {
  assert.equal(
    normalizeNewsTopic("Культура", "В метро изменили правила провоза багажа", "Новые правила перевозки предметов вступят в силу в январе."),
    "Транспорт"
  );
  assert.equal(
    normalizeNewsTopic("Транспорт", "В музее открылась выставка современного искусства", "Экспозиция посвящена художникам XX века."),
    "Культура"
  );
  assert.equal(
    normalizeNewsTopic("Экономика и бизнес", "Суд вынес приговор бывшему директору банка", "Суд признал его виновным в мошенничестве."),
    "Право и суды"
  );
});

test("confidence values normalize percentages and clamp invalid bounds", () => {
  assert.equal(confidenceValue(85), 0.85);
  assert.equal(confidenceValue(0.7), 0.7);
  assert.equal(confidenceValue(140), 1);
  assert.equal(confidenceValue(-4), 0);
  assert.equal(confidenceValue("not-a-number", 0.42), 0.42);
});

test("event entities are normalized, bounded and deduplicated", () => {
  assert.deepEqual(normalizeEventEntities({
    people: [" Иван Иванов ", "Иван Иванов", ""],
    organizations: "РЖД; МЧС",
    locations: ["Москва"],
    objects: ["поезд"]
  }), {
    people: ["Иван Иванов"],
    organizations: ["РЖД", "МЧС"],
    locations: ["Москва"],
    objects: ["поезд"]
  });
});

test("event dates only accept real ISO calendar dates", () => {
  assert.equal(normalizeEventDate("2026-12-20"), "2026-12-20");
  assert.equal(normalizeEventDate("2026-02-31"), null);
  assert.equal(normalizeEventDate("20.12.2026"), null);
  assert.equal(normalizeEventDate(null), null);
});

test("event completeness gate requires action, type, title and one grounded entity or place", () => {
  assert.equal(hasStructuredEventData({
    event_title:"Суд вынес решение",
    event_type:"Судебное решение",
    event_action:"Суд вынес решение по делу",
    event_entities:{organizations:["Верховный суд"]}
  }),true);
  assert.equal(hasStructuredEventData({
    event_title:"Суд вынес решение",
    event_type:"Судебное решение",
    event_action:"Суд вынес решение по делу"
  }),false);
  assert.equal(hasStructuredEventData({
    event_title:"Суд вынес решение",
    event_action:"Суд вынес решение по делу",
    event_place:"Москва"
  }),false);
});

test("event fingerprint is deterministic and requires enough evidence", () => {
  const event = {
    event_title: "Взрыв на промышленном предприятии",
    event_type: "Промышленная авария",
    event_action: "На территории предприятия произошёл взрыв",
    event_place: "Омск",
    event_date: "2026-12-20",
    event_entities: {organizations:["Сибирский химический комбинат"],locations:["Омск"]},
    event_confidence: 0.92
  };
  const key = buildEventFingerprint(event);
  assert.equal(typeof key, "string");
  assert.equal(key.length, 48);
  assert.equal(buildEventFingerprint(event), key);
  assert.equal(buildEventFingerprint({...event,event_confidence:0.2}), null);
  assert.equal(buildEventFingerprint({...event,event_title:"",event_action:"",event_entities:{}}), null);
});

test("adaptive scheduler spreads a normal queue and shortens stale backlog", () => {
  const gap = adaptivePublicationGapSeconds(8, 0, 0, 0);
  assert.ok(gap >= 125 && gap <= 140, `expected ~2m12s gap, got ${gap}`);
  assert.equal(adaptivePublicationGapSeconds(1, 0, 0, 0), 60);
  assert.equal(adaptivePublicationGapSeconds(8, 0, 0, 3 * 60 * 60), 60);
  assert.ok(adaptivePublicationGapSeconds(12, 12, 45, 0) <= gap);
});

test("Kyrune router starts with Mini and uses independent base-model pool", () => {
  const order = kyruneModelOrder("news_analysis_editorial");
  assert.equal(order[0], "kyrune-mini-1.0-free");
  assert.ok(order.includes("glm-5.3-flash"));
  assert.ok(order.includes("qwen-3.5-27b"));
  assert.equal(kyruneQuotaBucket("kyrune-mini-1.0-free"), "kyrune");
  assert.equal(kyruneQuotaBucket("deepseek-v3.2"), "kyrune_base");
  const verification = kyruneModelOrder("event_verification");
  assert.equal(verification[0], "deepseek-v3.2");
});

test("media caption is never silently truncated", () => {
  assert.throws(() => formatSingleMediaArticleCaption({
    headline: "Важная новость",
    summary: "x".repeat(400)
  }), /complete text-only post/i);
  const caption = formatSingleMediaArticleCaption({
    source: "Тестовый источник",
    headline: "Важное решение принято",
    summary: "Ведомство сообщило о принятом решении и назвало сроки его вступления в силу.",
    why_it_matters: "",
    regions: "Москва"
  });
  assert.ok(caption.length <= 1024);
});
