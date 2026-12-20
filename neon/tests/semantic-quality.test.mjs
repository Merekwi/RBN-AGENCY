import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeImageSearchQueries,
  topicImageFallbackSpec,
  buildExpandedImageQueries,
  storyTokenSet,
  findDuplicateStory,
  isNonRussianEditorialItem,
  imageCandidateScore,
  imageFallbackCandidateScore,
  imageHasGeographicConflict,
  imageGeoCountrySet,
  appendPhotoCredit
} from "../index.mjs";

test("image queries are normalized, deduplicated and reject CJK contamination", () => {
  const values = normalizeImageSearchQueries([
    "public holidays in Russia",
    "public holidays in Russia",
    "New Year holidays calendar Russia",
    "разведывательного 航空公司"
  ]);
  assert.deepEqual(values, [
    "public holidays in Russia",
    "New Year holidays calendar Russia"
  ]);
});

test("holiday stories generate broad country-level image searches", () => {
  const post = {
    headline: "В России объявили дополнительный нерабочий день на Новый год",
    summary: "Дополнительный выходной включили в график новогодних праздников.",
    topic: "Общество",
    event_title: "Дополнительный выходной на Новый год",
    event_type: "Изменение праздничного календаря",
    event_action: "Дополнительный нерабочий день",
    event_place: "Россия",
    regions: ["Россия"]
  };
  const spec = topicImageFallbackSpec(post);
  assert.ok(spec.terms.includes("holiday"));
  assert.ok(spec.queries.some(query => /public holidays russia/i.test(query)));
  const expanded = buildExpandedImageQueries(post, 8);
  assert.ok(expanded.some(query => /public holidays russia/i.test(query)));
  assert.ok(expanded.some(query => /new year holidays calendar russia/i.test(query)));
});

test("wrong topic labels cannot inject unrelated image concepts", () => {
  const post = {
    headline: "Россия в ноябре утроила экспорт свинины в Китай",
    summary: "Экспорт свинины из России в Китай вырос втрое.",
    topic: "Спорт",
    event_title: "Рост экспорта свинины из России в Китай",
    event_type: "Торговое событие",
    event_action: "Увеличение поставок свинины",
    event_place: "Россия, Китай",
    regions: ["Россия", "Китай"]
  };
  const queries = buildExpandedImageQueries(post, 10).join(" ").toLowerCase();
  assert.match(queries, /pig farming|pork|livestock|meat production/);
  assert.doesNotMatch(queries, /football|soccer|stadium|\\bsport\\b/);
  const spec = topicImageFallbackSpec(post);
  assert.match(spec.queries.join(" ").toLowerCase(), /pig farming|pork|livestock|meat processing/);
});

test("meteor shower searches do not inherit unrelated construction concepts from article body", () => {
  const post = {
    headline: "Пик метеорного потока Урсиды станет завершающим звездопадом 2026 года",
    summary: "В статье упоминаются зимние праздники, городское строительство и другие события.",
    topic: "Наука и технологии",
    event_title: "Метеорный поток Урсиды",
    event_type: "Астрономическое явление",
    event_action: "Максимум активности метеорного потока",
    event_place: "Северное полушарие",
    regions: ["Северное полушарие"],
    image_search_queries: ["Ursid meteor shower", "Winter meteor shower Northern Hemisphere", "Shooting stars December 2026"]
  };
  const queries = buildExpandedImageQueries(post, 10).join(" ").toLowerCase();
  assert.match(queries, /meteor|shooting stars|astronomy/);
  assert.doesNotMatch(queries, /construction|building/);
});

test("headline-level legal event outranks incidental drones mentioned in article", () => {
  const spec = topicImageFallbackSpec({
    headline: "Россиянина оштрафовали за лайк комментарию к видео с дронами",
    summary: "В публикации упоминались беспилотники, военная техника и обстоятельства административного дела.",
    topic: "Право и суды",
    event_title: "Штраф за лайк комментарию к видео",
    event_type: "Правонарушение",
    event_action: "Назначение административного штрафа",
    event_place: "Россия"
  });
  const queries = spec.queries.join(" ").toLowerCase();
  assert.match(queries, /courthouse|courtroom|legal system|justice/);
  assert.doesNotMatch(queries, /drone|aircraft|military/);
});

test("truck imports use commercial vehicle concepts, not livestock concepts", () => {
  const spec = topicImageFallbackSpec({
    headline: "Россия в ноябре удвоила импорт китайских грузовиков",
    summary: "Поставки грузовых автомобилей из Китая в Россию выросли.",
    topic: "Спорт",
    event_title: "Рост импорта грузовиков из Китая",
    event_action: "Увеличение импорта коммерческого транспорта",
    event_place: "Россия, Китай",
    regions: ["Россия", "Китай"]
  });
  assert.match(spec.queries.join(" ").toLowerCase(), /commercial trucks|freight trucks/);
  assert.doesNotMatch(spec.queries.join(" ").toLowerCase(), /pig farming|pork|livestock/);
});

test("Russian inflections converge for event deduplication", () => {
  const tokens = storyTokenSet("Крымский Крымского Крымскому мосту");
  assert.ok(tokens.has("крым"));
  assert.ok(tokens.has("мост"));
});

test("same event is detected across different headlines and source wording", () => {
  const first = {
    id: 1,
    headline: "Украина атаковала Крымский мост",
    summary: "После удара движение по мосту временно ограничили.",
    event_title: "Атака на Крымский мост",
    event_type: "Военное действие",
    event_action: "Удар по Крымскому мосту",
    event_place: "Крымский мост",
    event_date: "2026-12-20",
    event_entities: { people: [], organizations: ["Украина"], locations: ["Крым"], objects: ["Крымский мост"] },
    posted_at: "2026-12-20T08:00:00.000Z",
    url: "https://example.com/a"
  };
  const second = {
    id: 2,
    headline: "Атака по Крымскому мосту: движение остановлено",
    summary: "Проезд по Крымскому мосту приостановили после удара.",
    event_title: "Атака на Крымский мост",
    event_type: "Военное действие",
    event_action: "Удар по Крымскому мосту",
    event_place: "Крымский мост",
    event_date: "2026-12-20",
    event_entities: { people: [], organizations: ["Украина"], locations: ["Крым"], objects: ["Крымский мост"] },
    posted_at: "2026-12-20T08:04:00.000Z",
    url: "https://example.com/b"
  };
  const duplicate = findDuplicateStory(second, [first]);
  assert.equal(duplicate?.id, 1);
});

test("English placeholder event metadata is rejected", () => {
  assert.equal(isNonRussianEditorialItem({
    headline: "В России объявили дополнительный выходной день",
    summary: "Власти уточнили график новогодних праздников и дату отдыха.",
    topic: "Общество",
    event_title: "Rapid AI Evolution",
    event_type: "Technology Advancement",
    event_action: "Government policy announcement",
    event_place: "Global"
  }), true);
});

test("short English event type labels are rejected", () => {
  assert.equal(isNonRussianEditorialItem({
    headline: "Россия в ноябре удвоила импорт китайских грузовиков",
    summary: "Импорт китайских грузовиков в Россию заметно вырос по итогам ноября.",
    topic: "Экономика",
    event_title: "Рост импорта грузовиков из Китая",
    event_type: "trade",
    event_action: "Удвоение объёма поставок",
    event_place: "Россия"
  }), true);
});

test("presidential statements do not trigger generic polling-station image searches", () => {
  const spec = topicImageFallbackSpec({
    headline: "Президент Кубы предупредил о последствиях возможной атаки",
    summary: "Глава Кубы заявил о готовности ответить на возможную атаку.",
    event_place: "Остров Кубы",
    regions: ["Куба"]
  });
  assert.deepEqual([...imageGeoCountrySet("Остров Кубы")], ["cuba"], "country detection returned: " + JSON.stringify([...imageGeoCountrySet("Остров Кубы")]));
  assert.ok(spec.queries.some(query => /government building cuba/i.test(query)), JSON.stringify({geo:[...imageGeoCountrySet("Остров Кубы")],queries:spec.queries,terms:spec.terms}));
  assert.equal(spec.queries.some(query => /polling station|election voting/i.test(query)), false);
});

test("photo selection rejects a different country even when topical words match", () => {
  const cubaStory = {
    headline: "Президент Кубы предупредил о последствиях возможной атаки",
    summary: "Глава Кубы заявил о готовности ответить на возможную атаку.",
    event_place: "Остров Кубы",
    regions: ["Куба"],
    event_entities: { people: [], organizations: [], locations: ["Куба"], objects: [] }
  };
  const foreignPollingImage = "Polling station, Ouagadougou, 29 Nov 2015.jpg";
  const cubaImage = "Government building in Havana, Cuba";
  assert.equal(imageHasGeographicConflict(cubaStory, foreignPollingImage), true);
  assert.equal(imageHasGeographicConflict(cubaStory, cubaImage), false);
});

test("image credit is one compact linked line with only provider and license code", () => {
  const caption = appendPhotoCredit(
    "News headline\n\nShort summary",
    "Wikimedia Commons",
    "CC0",
    "https://commons.wikimedia.org/wiki/File:sample.jpg",
    "https://creativecommons.org/publicdomain/zero/1.0/"
  );
  assert.match(caption, /WIKI/);
  assert.match(caption, /CC0/);
  assert.match(caption, /\n\n<a href=/);
  assert.ok(caption.length <= 1024);
  assert.equal(appendPhotoCredit("x".repeat(1020), "Wikimedia Commons", "PD", "https://example.com", "https://example.com/license"), null);
});

test("irrelevant image metadata is rejected while a broad topical image can pass", () => {
  const post = {
    headline: "В России объявили дополнительный нерабочий день на Новый год",
    summary: "Дополнительный выходной включили в календарь новогодних праздников.",
    topic: "Общество",
    event_title: "Дополнительный выходной на Новый год",
    event_type: "Изменение праздничного календаря",
    event_action: "Дополнительный нерабочий день",
    event_place: "Россия",
    regions: ["Россия"],
    image_search_queries: [
      "public holidays in Russia",
      "New Year holidays calendar Russia",
      "Russian public holiday calendar"
    ],
    event_entities: { people: [], organizations: [], locations: ["Россия"], objects: [] }
  };
  const relevantPage = {
    title: "New Year public holiday celebrations in Russia",
    categories: []
  };
  const relevantMetadata = {
    ImageDescription: { value: "Public holidays and New Year celebration in Russia" }
  };
  const irrelevantPage = {
    title: "Traffic jam on Raissa Okipnaya Street, Kyiv",
    categories: []
  };
  const irrelevantMetadata = {
    ImageDescription: { value: "Old city traffic congestion in Kyiv" }
  };
  assert.ok(imageCandidateScore(post, relevantPage, relevantMetadata));
  assert.equal(imageCandidateScore(post, irrelevantPage, irrelevantMetadata), null);
  assert.ok(imageFallbackCandidateScore(post, relevantPage, relevantMetadata));
  assert.equal(imageFallbackCandidateScore(post, irrelevantPage, irrelevantMetadata), null);
});
