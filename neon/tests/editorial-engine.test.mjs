import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeNewsTopic,
  confidenceValue,
  normalizeEventEntities,
  normalizeEventDate,
  hasStructuredEventData,
  hasEditorialSourceAssessment,
  isAdministrativeTestContent,
  containsCjkContamination,
  isNonRussianEditorialItem,
  eventImageSubjectAnchors,
  imageCandidateScore,
  imageFallbackCandidateScore,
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

test("Kyrune router only returns models supported by the ERO gateway", () => {
  const order = kyruneModelOrder("news_analysis_editorial");
  assert.equal(order[0], "kyrune-mini-1.0-free");
  assert.deepEqual(order, [
    "kyrune-mini-1.0-free",
    "glm-5.3-flash",
    "glm-5.3",
    "euryale-70b-v2.3",
    "magnum-v4-70b-se"
  ]);
  assert.equal(kyruneQuotaBucket("kyrune-mini-1.0-free"), "kyrune");
  assert.equal(kyruneQuotaBucket("glm-5.3"), "kyrune_base");
  const verification = kyruneModelOrder("event_verification");
  assert.equal(verification[0], "glm-5.3");
  assert.equal(kyruneModelOrder("news_analysis_editorial", "deepseek-v3.2")[0], "kyrune-mini-1.0-free");
});

test("mixed Chinese characters in Russian editorial text trigger language rejection", () => {
  assert.equal(containsCjkContamination("разведывательного 航空公司"), true);
  assert.equal(isNonRussianEditorialItem({
    headline: "Самолёт НАТО летал у границы",
    summary: "разведывательного 航空公司 более часа"
  }), true);
  assert.equal(containsCjkContamination("Boeing E-3A Sentry НАТО"), false);
  assert.equal(isNonRussianEditorialItem({
    headline: "Самолёт Boeing E-3A Sentry летал у границы НАТО",
    summary: "По данным источника, борт находился в районе стыка границ более часа."
  }), false);
});

test("source assessment requires an identifiable source and attribution for claims", () => {
  assert.equal(hasEditorialSourceAssessment({
    source_type: "news_agency",
    claim_status: "attributed_claim",
    source_attribution: "Министерство обороны Беларуси",
    headline: "Минобороны Беларуси заявило о полёте самолёта",
    summary: "По данным ведомства, борт находился в районе границы более часа."
  }), true);
  assert.equal(hasEditorialSourceAssessment({
    source_type: "news_agency",
    claim_status: "attributed_claim",
    source_attribution: "Министерство обороны Беларуси",
    headline: "Самолёт НАТО более часа летал у границы",
    summary: "Борт находился в районе стыка границ более часа."
  }), false);
  assert.equal(hasEditorialSourceAssessment({
    source_type: "repost_or_screenshot",
    claim_status: "unclear",
    source_attribution: ""
  }), false);
  assert.equal(hasEditorialSourceAssessment({
    source_type: "social_media",
    claim_status: "reported_fact",
    source_attribution: "Официальный аккаунт ведомства",
    headline: "Ведомство опубликовало сообщение",
    summary: "В сообщении говорится о происшествии."
  }), false);
  assert.equal(hasEditorialSourceAssessment({
    source_type: "repost_or_screenshot",
    claim_status: "attributed_claim",
    source_attribution: "Министерство обороны Беларуси",
    headline: "Минобороны Беларуси заявило о полёте самолёта",
    summary: "По данным ведомства, борт находился у границы более часа."
  }), true);
});

test("test and draft messages are rejected as administrative content", () => {
  assert.equal(isAdministrativeTestContent("Тест закрепления поста в канале"), true);
  assert.equal(isAdministrativeTestContent("Проверка работы бота перед публикацией"), true);
  assert.equal(isAdministrativeTestContent("Ведомство опубликовало официальный доклад"), false);
});

test("image selection rejects an archive photo that only shares country or topic words", () => {
  const post = {
    headline: "Самолёт ДРЛО Boeing E-3A Sentry НАТО летал у границы Беларуси, Польши и Украины",
    summary: "По данным ведомства, самолёт более часа находился в районе стыка границ.",
    topic: "Политика",
    event_title: "Полёт самолёта ДРЛО Boeing E-3A Sentry НАТО",
    event_action: "Самолёт Boeing E-3A Sentry патрулировал воздушное пространство",
    event_place: "район стыка границ Беларуси, Польши и Украины",
    event_entities: {
      people: [],
      organizations: ["НАТО"],
      locations: ["Беларусь", "Польша", "Украина"],
      objects: ["Boeing E-3A Sentry"]
    }
  };
  const unrelatedPage = {
    title: "File:Kyiv traffic jam on Raisa Okipnoi Street 2007.jpg",
    categories: [{title:"Category:Traffic in Kyiv"},{title:"Category:Ukraine"}]
  };
  const unrelatedMetadata = {
    ImageDescription: {value:"Traffic jam on Raisa Okipnoi Street in Kyiv, Ukraine, 2007."}
  };
  assert.deepEqual(eventImageSubjectAnchors(post).sort(), ["boeing", "sentry", "нато"]);
  assert.equal(imageCandidateScore(post, unrelatedPage, unrelatedMetadata), null);
  assert.equal(imageFallbackCandidateScore(post, unrelatedPage, unrelatedMetadata), null);
  const relevantPage = {
    title: "File:Boeing E-3 Sentry airborne early warning aircraft.jpg",
    categories: [{title:"Category:Military aircraft"}]
  };
  const relevantMetadata = {
    ImageDescription: {value:"A Boeing E-3 Sentry NATO Airborne Warning and Control System aircraft in flight."}
  };
  assert.ok(imageCandidateScore(post, relevantPage, relevantMetadata));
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
