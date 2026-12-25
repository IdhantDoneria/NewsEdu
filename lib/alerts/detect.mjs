/**
 * Story alert detection: which clusters deserve to interrupt a reader?
 *
 * Pure and deterministic. `detectStoryAlerts(clusters, { now })` scores every
 * cluster 0-100 from five signals and keeps the ones that reach `notable`:
 *
 *   severity     what happened (curated, stemming-tolerant event vocabulary)
 *   surprise     how unexpected it is (abrupt, unprecedented, first-ever ...)
 *   freshness    how recently the story was FIRST reported (continuing stories
 *                are penalised unless they are escalating right now)
 *   velocity     how many independent outlets, how quickly
 *   significance the story's own rank score from the ingestion pipeline
 *
 * A story must also have "impact" (a severe or surprising event) at all, and
 * a single outlet can never reach `critical` or `breaking`. Opinion, analysis,
 * explainers, live blogs, sports, entertainment, lifestyle and routine
 * scheduled data releases are excluded outright.
 *
 * The score is explainable: `scoreCluster` returns every component so tests
 * and tuning can see why a story landed where it did.
 */

import { tierFor, TIER_MIN_SCORE } from './match.mjs';
import { outletKey } from '../text.mjs';
import { topicById } from '../intelligence/topics.mjs';

const MIN = 60_000;
const HOUR = 3_600_000;

/** Tunables, exported so tests and the tuning notes can refer to them. */
export const PARAMS = {
  continuingAfterH: 18, // first reported longer ago than this: a continuing story
  recentWindowMs: 90 * MIN, // "reporting right now"
  escalationWindowMs: 3 * HOUR,
  impactGate: 18, // severity + 1.5 * surprise must reach this ...
  minSeverity: 14, // ... and severity alone must reach this: surprise is not an event
  recentSeverityWindowMs: 6 * HOUR, // what counts as new for a continuing story
  singleOutletCap: 69, // one outlet can never be breaking or critical
  criticalMinOutlets: 3,
  criticalMinTopSeverity: 38, // critical needs a top-class event (100+ dead, coup, war, nuclear, 25+ dead ...)
  maxSeverity: 44,
  maxSurprise: 14,
  maxTitle: 140,
  maxWhy: 160,
  dedupeJaccard: 0.5,
};

/* --------------------------------- text helpers --------------------------------- */

const clean = (s) =>
  String(s ?? '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

function clip(text, max) {
  const t = clean(text);
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, '')}…`;
}

/* ------------------------------ hard exclusions ------------------------------ */

const OPINION =
  /^(?:opinion|analysis|explainer|commentary|editorial|perspective|column|review|podcast|newsletter|video|photos?|gallery|live|watch|listen|q&a|interview|essay|letters?|sponsored|advertorial|the week ahead|morning bell|market minute)\b\s*[:|\u2013\u2014-]|^analysis\b|^(?:why|how|what)\b|\b(?:a look at|where .{3,40} stands|what to expect|what'?s next|everything you need|key questions|at a glance|by the numbers|in pictures|factbox|fact box|timeline of|a year in review|year in review)\b|\blive\s*[:|]|\band other \w+ news\b|\b(?:live (?:blog|updates?|coverage|stream)|as it happened|minute[- ]by[- ]minute|opinion piece|op-ed|podcast|newsletter|weekly (?:briefing|digest|roundup)|daily (?:briefing|digest)|week ahead|what to watch|takeaways?|key takeaways|explained|explainer|a guide to|guide to|things to know|what (?:it|this) means|what happens next|what we know|what to know|what to make of|here'?s (?:what|why|how)|why (?:it|this|the|you|we|is|are|does|did|do|has|have|your|investors)\b|how (?:to|the|this|it|we|you|israel|china|russia|trump|one|a|an)\b|the case (?:for|against)|scenarios?|lessons|\d+ (?:things|ways|reasons|tips|questions|charts|takeaways)|best (?:of|way|ways)|roundup|digest|founder summit|save up to|webinar|register now)\b/i;

// Real wire headlines almost never carry a question mark; explainers and features do.
const QUESTION = /\?/;

const SPORTS =
  /\b(?:premier league|la liga|serie a|bundesliga|ligue 1|champions league|europa league|world cup|nba|nfl|nhl|mlb|mls|ipl|test match|t20|odi|grand slam|wimbledon|formula (?:1|one)|f1|grand prix|olympics?|olympic|paralympics?|boxing|boxer|ufc|wrestl\w+|cricket\w*|rugby|golf(?:er)?|tennis|football(?:er)?s?|soccer|basketball|baseball|hockey|striker|goalkeeper|midfielder|transfer window|man(?:chester)? utd|manchester united|real madrid|chelsea|arsenal|liverpool|barcelona|mbappe|wickets?|marathon|athlet\w+|world series|super bowl|playoffs?|league title|jake paul|long jumper|batting|innings|fixture|relegat\w+|promotion race|west indies|(?:hits?|scores?|smash(?:es|ed)?)\s+(?:a |his |her |an unbeaten )?(?:maiden )?centur(?:y|ies)|coach(?:ing)? (?:sacked|fired|resigns)|sports?)\b/i;
// A sporting word does not hide a real tragedy ("football team bus crash kills 12").
const TRAGEDY = /\b(?:killed|kills|dead|dies|died|deaths?|fatal(?:ly)?|crash(?:es|ed)?|stampede|shooting|bomb\w*|terror\w*|earthquake)\b/i;

const ENTERTAINMENT =
  /\b(?:box office|movie|film(?:s|maker)?|trailer|album|singer|rapper|actor|actress|oscars?|grammys?|emmys?|golden globes?|bafta|red carpet|netflix|disney\+?|hbo|streaming (?:service|series)|tv (?:show|series)|season (?:finale|premiere)|sitcom|reality (?:tv|show)|celebrity|celebrities|kardashian|taylor swift|beyonce|markle|royal (?:family|wedding)|fan-made|fandom|concert|tour dates|k-?pop|youtube star|influencer|hollywood|bollywood|spy drama|book(?:s)? (?:review|club|festival)|novel|memoir|ian mcewan|museum)\b/i;

const LIFESTYLE =
  /\b(?:recipes?|horoscope|fashion|wellness|diet|skincare|holiday gifts?|gift guide|best (?:credit cards?|laptops?|phones?)|things to do|travel tips?|plan a trip|how to plan|weekend getaway|home insurance|credit card|mortgage rates today|dividend stocks|stocks? to (?:buy|watch)|cost of living drives|bequest|outliving|retire(?:ment)?|personal finance|dear (?:abby|prudence)|linkedin photo|reese'?s|hershey|cruise ship|passengers off|hiring wrong|talent market|founder'?s? (?:path|journey)|product-market fit|raise a series|investment thesis|win early-stage)\b/i;

// Scheduled statistics and decisions: the headline is news, an interruption it is not.
const ROUTINE_DATA =
  /\b(?:gdp|gross domestic product|cpi|ppi|consumer (?:prices?|price index|confidence|sentiment|spending)|producer prices?|wholesale prices?|inflation (?:rate|data|figures|numbers|rises?|jumps?|accelerates?|eases?|cools?|slows?|falls?)|jobless claims|jobs? (?:report|data|numbers)|nonfarm|non-farm|payrolls?|unemployment rate|retail sales|industrial production|manufacturing (?:pmi|output|activity)|pmi|trade (?:deficit|surplus|balance)|current account|housing starts|home sales|durable goods|factory orders|budget deficit|economy (?:grew|shrank|expanded|contracted)|economic growth|quarterly (?:results|earnings|profit)|q[1-4] (?:results|earnings|profit)|earnings (?:beat|miss|report|season|call)|profit (?:rises|falls|jumps|drops|slumps)|revenue (?:rises|falls|jumps|drops)|(?:keeps?|holds?|leaves?|maintains?) (?:key |benchmark |interest |the )?(?:interest )?(?:rates?|policy rate|benchmark)(?: on hold| unchanged| steady)?|rates? (?:on hold|unchanged|decision)|rate (?:pause|decision|hike|cut)s?|(?:fed|ecb|boe|boj|rba|rbi)\b[^.]{0,30}\b(?:decision|meeting|minutes|press conference)|fed (?:rate|decision)|survey|poll|approval rating|opinion poll)\b/i;
const SURPRISE_OVERRIDE = /\b(?:emergency|shock|shocks|shocking|unexpected|unexpectedly|surprise|surprises|stunning|unscheduled|abrupt|abruptly)\b/i;

/**
 * Why a headline can never alert (null when it may).
 * @returns {string|null} a short reason code
 */
export function exclusionReason(title, summary = '') {
  const t = clean(title);
  if (!t) return 'empty';
  if (OPINION.test(t)) return 'opinion-or-explainer';
  if (QUESTION.test(t)) return 'question';
  const body = `${t} ${clean(summary).slice(0, 160)}`;
  if (SPORTS.test(t) && !TRAGEDY.test(t)) return 'sports';
  if (ENTERTAINMENT.test(t) && !TRAGEDY.test(t)) return 'entertainment';
  if (LIFESTYLE.test(t)) return 'lifestyle';
  if (ROUTINE_DATA.test(t) && !SURPRISE_OVERRIDE.test(body)) return 'routine-data';
  return null;
}

/* ----------------------------- severity vocabulary ----------------------------- */

const MONEY = /(?:[$£€]|usd |eur |gbp )\s?(\d[\d,]*(?:\.\d+)?)\s?(trillion|tn|billion|bn|million|m\b|mn|b\b)/gi;

/** Largest money amount in a text, in billions (0 when none). */
export function biggestMoneyBn(text) {
  let best = 0;
  for (const m of String(text).matchAll(MONEY)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(n)) continue;
    const unit = m[2].toLowerCase();
    const bn = unit.startsWith('t') ? n * 1000 : unit.startsWith('b') ? n : n / 1000;
    if (bn > best) best = bn;
  }
  return best;
}

const WORD_COUNTS = { dozens: 24, scores: 40, hundreds: 200, thousands: 2000 };

/** Largest death count a headline states (0 when none). "Dies at 92" is an age, not a toll. */
export function deathCount(text) {
  let t = clean(text).toLowerCase();
  t = t
    .replace(/\b(?:dies?|died|dead|death)\s+(?:at|aged)\s+\d+/g, ' ')
    .replace(/\baged?\s+\d+/g, ' ')
    .replace(/\b\d+-year-olds?\b/g, ' ')
    .replace(/\b(?:in|since|by|of|from|until)\s+(?:19|20)\d\d\b/g, ' ');
  let best = 0;
  const take = (raw) => {
    const n = Number(String(raw).replace(/,/g, ''));
    if (Number.isFinite(n) && n < 1_000_000 && n > best) best = n;
  };
  const verbs = '(?:kill(?:ed|s|ing)?|die[sd]?|dead|deaths?|fatalities|victims|lives|toll|injur\\w+)';
  for (const m of t.matchAll(new RegExp(`\\b${verbs}\\b[^.;]{0,28}?\\b(\\d{1,3}(?:,\\d{3})+|\\d+)\\b`, 'g'))) take(m[1]);
  for (const m of t.matchAll(new RegExp(`\\b(\\d{1,3}(?:,\\d{3})+|\\d+)\\s+(?:[a-z-]+\\s+){0,2}${verbs}\\b`, 'g'))) take(m[1]);
  for (const m of t.matchAll(new RegExp(`\\b(dozens|scores|hundreds|thousands)\\b[^.;]{0,24}\\b${verbs}\\b`, 'g'))) take(WORD_COUNTS[m[1]]);
  for (const m of t.matchAll(new RegExp(`\\b${verbs}\\b[^.;]{0,16}\\b(dozens|scores|hundreds|thousands)\\b`, 'g'))) take(WORD_COUNTS[m[1]]);
  return best;
}

// "the fire that killed 168" is background to today's news (an apology, a resignation), not today's toll.
const BACKGROUND_DEATHS = /\b(?:that|which|who|after|following|since|over|despite)\b[^.]{0,30}\b(?:killed|kills|left|claimed|died|dead)\s+(?:at least |more than |nearly |about )?\d/i;

const deathWeight = (n) => (n >= 100 ? 42 : n >= 25 ? 38 : n >= 10 ? 34 : n >= 5 ? 30 : n >= 2 ? 26 : n >= 1 ? 22 : 0);

const NOT_A_DEAL = '(?!\\s+(?:a|an|the)?\\s*(?:deal|agreement|accord|balance|compromise|pact|chord|partnership|truce|down|out|back|up|gold|oil|lucky|gusher|it))';
const LEADER = 'president|prime minister|premier|chancellor|(?<!burger )(?<!stephen )king|(?<!band )queen|pope|emperor|monarch|head of state|supreme leader|emir|sultan|dictator|strongman';
const OFFICIAL =
  'minister|secretary|speaker|governor|mayor|ceo|chief executive|chair(?:man|woman|person)?|head of|director|commissioner|commander|general|admiral|prosecutor|ambassador|chief|leader|central bank|police chief|spy chief|founder';
const EXIT = 'resign(?:s|ed|ation)?|steps? down|stepping down|to step down|quits?|ousted|ousts|forced out|removed from office|dismisse[sd]|sacked|sacks';
const FIRE_VERB = 'fires?|fired|sacks?|sacked|ousts?|ousted|dismisse[sd]|dismisses';
const FIRE_ROLE = 'ceo|chief|president|minister|general|director|commander|head|chair(?:man|woman|person)?|governor|secretary|chancellor|prosecutor|ambassador|admiral|speaker|premier|leader|commissioner|chairman';

/**
 * The event vocabulary. Each rule has an id, a short chip label, a weight (0-44
 * on the severity scale) or a function of the text returning a weight, and a
 * pattern that is deliberately narrow: ambiguous words only count in the
 * context that makes them events ("fired tear gas" is violence, "fired the
 * CEO" is a dismissal, "fired up" is neither).
 */
const RULES = [
  // ---- deaths and violence
  { id: 'deaths', label: 'Deaths reported', weight: (t) => deathWeight(deathCount(t)) * (BACKGROUND_DEATHS.test(t) ? 0.7 : 1) || (/\b(?:deadly|fatal(?:ly)?|death toll|massacre|slain|casualties)\b/i.test(t) ? 24 : 0) },
  { id: 'leader-death', label: 'Leader dies', re: new RegExp(`\\b(?:${LEADER})\\b[^.]{0,40}\\b(?:dies|died|dead|death(?! (?:sentence|penalty|toll))|assassinat\\w+|killed)\\b|\\b(?:death of|assassination of)\\s+(?:the\\s+)?(?:\\w+\\s+){0,2}(?:${LEADER})\\b`, 'i'), weight: 38 },
  { id: 'assassination', label: 'Assassination', re: /\bassassinat(?:e[sd]?|ion|ing)\b|\bassassin\b/i, weight: 36 },
  { id: 'attack', label: 'Attack', re: /(?<!heart )(?<!panic )(?<!asthma )(?<!cyber)(?<!cyber-)\battack(?:s|ed|ing)?\b(?!\s+ads?\b)|\bbombings?\b|(?<!smoke )(?<!stink )(?<!bath )(?<!cherry )(?<!cluster )\bbombs?\b(?! cyclone)|\bbombed\b|\bexplosions?\b|\b(?:gas|car|suicide|market|pipeline|massive|powerful|deadly|fatal)\s+blasts?\b|\bblasts?\s+(?:rocks?|kills?|killed|hits?|tears?|injures?|wounds?|hit)\b|\bshell(?:ing|ed)\b|\bambush\w*|\bmassacre\b|\bsuicide bomb\w*|\bgunmen\b|\bterror(?:ist|ism)?\b|\bfired (?:tear gas|rockets?|missiles?|shells?|shots?|live (?:rounds|ammunition)|bullets|artillery|warning shots)\b|\bopens? fire\b/i, weight: 28 },
  { id: 'strike', label: 'Military strikes', re: new RegExp(`\\b(?:air|drone|missile|rocket|aerial|naval|retaliatory)\\s?-?strikes?\\b|\\bstrikes?\\s+(?:hit|hits|kill|kills|killed|target(?:s|ed)?|pound(?:s|ed)?|batter(?:s|ed)?|devastate[sd]?)\\b|\\b(?:launch(?:es|ed)?|carr(?:y|ies|ied) out|conduct(?:s|ed)?|resum(?:e|es|ed)|new|fresh|deadly|overnight|massive|surprise)\\s+(?:\\w+\\s+){0,1}strikes?\\b${NOT_A_DEAL}|\\b(?:israeli|russian|ukrainian|iranian|u\\.?s\\.?|american|saudi|houthi|turkish|indian|pakistani|syrian|israel|russia|ukraine|iran)\\s+(?:\\w+\\s+)?strikes?\\b${NOT_A_DEAL}`, 'i'), weight: 26 },
  { id: 'shooting', label: 'Shooting', re: /\bmass shooting\b|\b(?:school|synagogue|mosque|church|nightclub|mall|concert)\s+shooting\b|\bshootings?\b(?!\s+(?:star|script|location|schedule|range))|\bstabbing (?:attack|spree|rampage)\b|\bshot (?:dead|and killed)\b|\brampage\b/i, weight: 26 },
  { id: 'murder', label: 'Killing', re: /\b(?:killing|murder|slaying|shooting)\s+of\s+(?:a\s+|the\s+|an\s+)?(?:\w+\s+)?(?:lawmaker|mp|senator|minister|mayor|journalist|judge|prosecutor|activist|candidate|politician|official|diplomat|opposition)\b|\b(?:lawmaker|senator|minister|mayor|journalist|judge|prosecutor|activist|candidate|politician|diplomat)\s+(?:shot dead|murdered|killed|stabbed)\b/i, weight: 28 },
  { id: 'evacuation', label: 'Mass evacuation', weight: (t) => {
    if (!/\bevacuat\w+/i.test(t)) return 0;
    const m = /(\d[\d,]*)\s*(?:people|residents|civilians|families)?/.exec(t.replace(/.*?evacuat\w+\s+(?:of\s+)?/i, ''));
    const n = m ? Number(m[1].replace(/,/g, '')) : 0;
    return n >= 10000 ? 28 : n >= 1000 ? 22 : 16;
  } },
  { id: 'hostage', label: 'Hostages', re: /(?<!held )(?<!being )\bhostages?\b(?! to\b)|\bkidnap\w*|\babduct(?:ed|ion|s)\b|\bhijack\w*/i, weight: 28 },
  { id: 'war', label: 'War escalation', re: /\bdeclares? war\b|\bwar (?:breaks? out|erupts?)\b|\b(?<!home )(?<!pitch )invad(?:es|ed|ing)\b|\b(?<!home )(?<!pitch )invasion\b|\btroops (?:enter|cross|storm|pour)\b|\bfull[- ]scale (?:war|invasion|offensive)\b|\bannex(?:es|ed|ation)\b|\bground offensive\b/i, weight: 40 },
  { id: 'ceasefire', label: 'Ceasefire change', re: /\b(?:ceasefire|cease-fire|truce)\s+(?:collapses?|collapsed|broken|breaks?|violated|ends?|ended|shattered|agreed|reached)\b|\b(?:agree[sd]?|agrees)\s+(?:to\s+)?(?:a\s+)?(?:ceasefire|cease-fire|truce)\b/i, weight: 24 },
  { id: 'nuclear-event', label: 'Nuclear', re: /\bnuclear\s+(?:test|strike|accident|leak|meltdown|attack|detonation|blast|incident|emergency)\b|\bradiation (?:leak|levels|spike|release)\b|\bmeltdown\b(?! of (?:stocks|markets))|\bdirty bomb\b/i, weight: 40 },
  { id: 'nuclear', label: 'Nuclear', re: /\bnuclear (?:weapons?|warheads?|plant|reactor|deal|talks|programme|program|site|threat|facility|facilities|material|arsenal|sabre|saber)\b|\benrich\w+ uranium\b|\buranium enrichment\b/i, weight: 18 },

  // ---- power and politics
  { id: 'coup', label: 'Coup', re: /\bcoup\b|\bjunta\b|\b(?:declares?|imposes?|imposed|announces?|under|lifts?|invokes?|extends?|ends?)\s+(?:\w+\s+)?martial law\b|\bmilitary takeover\b|\bseize[sd]? power\b|\boverthr(?:ow|ew|own)\w*|\btopple[sd]\b|\btoppling\b/i, weight: 40 },
  { id: 'emergency-rule', label: 'State of emergency', re: /\bstate of emergency\b|\bdeclares? (?:a )?(?:national |nationwide )?emergency\b|\bcurfew (?:imposed|declared|ordered)\b|\bimposes? (?:a )?curfew\b|\bnationwide lockdown\b/i, weight: 28 },
  { id: 'leader-exit', label: 'Leader exits', re: new RegExp(`\\b(?:${LEADER})\\b[^.]{0,50}\\b(?:${EXIT})\\b|\\b(?:${EXIT})\\b[^.]{0,30}\\b(?:${LEADER})\\b|\\bimpeach(?:ed|ment)\\b|\\bno-confidence (?:vote|motion)\\b|\\bgovernment (?:collapses?|falls?|collapsed|toppled)\\b|\\bcoalition (?:collapses?|collapsed|breaks? up)\\b|\\bparliament (?:dissolved|dissolves?)\\b`, 'i'), weight: 32 },
  { id: 'official-exit', label: 'Resignation', re: new RegExp(`\\b(?:${OFFICIAL})\\b[^.]{0,50}\\b(?:${EXIT})\\b|\\b(?:${EXIT})\\b[^.]{0,30}\\b(?:${OFFICIAL})\\b`, 'i'), weight: 24 },
  { id: 'dismissal', label: 'Top official fired', re: new RegExp(`\\b(?:${FIRE_VERB})\\s+(?:(?:the|its|his|her|their|a|top|chief|senior|longtime|army|navy|air force|police|central bank|finance|defen[cs]e|foreign|prime|interior|\\w+'s)\\s+){0,3}(?:${FIRE_ROLE})\\b`, 'i'), weight: 26 },
  { id: 'leader-arrest', label: 'Leader arrested', re: new RegExp(`\\b(?:arrest(?:s|ed)?|detain(?:s|ed)?|indict(?:s|ed)?|ousted)\\b[^.]{0,40}\\b(?:${LEADER}|opposition leader|mayor|governor|minister|ceo|billionaire|founder|chairman)\\b|\\b(?:${LEADER}|opposition leader|mayor|governor|minister|ceo|billionaire|founder|chairman)\\b[^.]{0,30}\\b(?:arrested|detained|indicted)\\b`, 'i'), weight: 28 },
  { id: 'sentenced', label: 'Sentencing', re: /\b(?:sentenced?|jailed|convicted|found guilty|life sentence|death (?:sentence|penalty))\b/i, weight: 16 },
  { id: 'unrest', label: 'Unrest', re: /\bstorm(?:s|ed)?\s+(?:the\s+)?(?:parliament|congress|capitol|embassy|presidential palace|government (?:building|headquarters))\b|\briots?\b|\bmass protests?\b|\bprotesters? (?:clash|killed|shot)\b|\bcivil unrest\b|\b(?:violent|brutal|deadly|harsh|security)\s+crackdown\b|\bcrackdown on (?:protesters|protests|dissent|demonstrators|opposition)\b/i, weight: 22 },
  { id: 'diplomatic-break', label: 'Diplomatic rupture', re: /\b(?:severs?|cuts?|breaks?|suspends?)\s+(?:all\s+)?(?:diplomatic|trade)\s+(?:ties|relations)\b|\bsevers?\s+(?:all\s+)?(?:ties|relations)\s+with\s+(?:the\s+)?(?:israel|iran|russia|ukraine|china|us|u\.s\.|united states|saudi|turkey|india|pakistan|north korea|taiwan)\b|\bexpels? (?:the\s+)?(?:\w+\s+)?(?:ambassador|diplomats?)\b|\brecalls? (?:its\s+)?ambassador\b|\btalks (?:collapse|break down|broke down)\b|\bwalks? out of (?:the\s+)?talks\b|\b(?:closes?|shuts?|seals?)\s+(?:its\s+)?(?:airspace|border|strait)\b|\bblockade\b/i, weight: 22 },
  { id: 'sanctions', label: 'Sanctions', re: /\b(?:imposes?|slaps?|announces?|lifts?|eases?|expands?)\s+(?:new\s+|fresh\s+|sweeping\s+|tough\s+|further\s+)?(?:\w+\s+)?sanctions\b|\bsanctions (?:on|against)\b|\bembargo\b/i, weight: 16 },
  { id: 'tariffs', label: 'Tariffs', re: /\b(?:imposes?|slaps?|announces?|raises?|hikes?|threatens?)\s+(?:[\w%-]+\s+){0,3}tariffs?\b/i, weight: 20 },
  { id: 'election', label: 'Election', re: /\b(?:wins?|won|loses?|lost|concedes?|sweeps?|ousts?)\b[^.]{0,30}\b(?:election|vote|runoff|referendum|presidency)\b|\bsnap (?:election|vote)s?\b|\belection (?:upset|result|results|called|annulled|postponed|cancelled|canceled)\b|\bpostpones? (?:the\s+)?elections?\b/i, weight: 18 },

  // ---- disasters and public safety
  { id: 'quake', label: 'Earthquake', weight: (t) => {
    if (!/\b(?:earthquakes?|quakes?|tsunami)\b/i.test(t)) return 0;
    const m = /\bmagnitude[- ](\d(?:\.\d)?)|\bm(\d\.\d)\b|(\d\.\d)[- ]magnitude/i.exec(t);
    const mag = m ? Number(m[1] || m[2] || m[3]) : 0;
    if (mag) return mag >= 7 ? 40 : mag >= 6 ? 34 : mag >= 5.5 ? 26 : 10;
    return /\bno (?:damage|injuries|casualties|tsunami)\b/i.test(t) ? 12 : 28;
  } },
  { id: 'eruption', label: 'Eruption', re: /\bvolcano\w*\s+erupt\w*|\bvolcanic eruption\b|\bvolcano erupts\b/i, weight: 26 },
  { id: 'storm', label: 'Storm landfall', re: /\b(?:hurricane|typhoon|cyclone|tornado(?:es)?|super ?storm)\b[^.]{0,30}\b(?:makes landfall|hits|slams|batters|devastat\w+|strikes|kills|landfall|tears)\b|\bmakes landfall\b/i, weight: 28 },
  { id: 'transport-crash', label: 'Transport disaster', re: /\b(?:plane|aircraft|airliner|jet|helicopter|bus|train|ferry|boat|ship|cargo ship|coach|truck|tram|metro|rail)\s+(?:crash(?:es|ed)?|collision|collides?|collided|derail\w*|capsiz\w+|sinks?|sank|disaster|accident)\b|\b(?:train|rail|bus|plane|air|ferry|boat|road|mid-air)\s+(?:crash|disaster|accident|tragedy|collision)\b|\bcrash(?:es|ed)?\s+(?:into|kills?|killed)\b|\bderail\w+|\bcapsiz\w+|\bshipwreck\b|\b(?:train|plane|bus|rail|flight|jet|aircraft)\b[^.]{0,30}\bcrash(?:es)?\b|\bcrash\b[^.]{0,40}\b(?:train|plane|bus|rail|flight|jet|aircraft)\b/i, weight: 32 },
  { id: 'collapse', label: 'Collapse', re: /\b(?:building|bridge|dam|roof|mine|tunnel|stadium|rock|cliff|scaffold\w*|tower|structure|balcony|ceiling)\s+(?:collaps\w+|gives way)\b|\bcollapse of (?:a |an |the )?(?:building|bridge|dam|roof|mine|tunnel|stadium)\b|\bdam (?:burst|breach\w*)\b|\bstampede\b/i, weight: 30 },
  { id: 'disaster', label: 'Disaster', re: /\bfloods?\b(?!\s+(?:the|into|with|airwaves|social|markets?|of|out))|\b(?:flooding|wildfires?|bushfires?|landslides?|mudslides?|avalanche|heatwave|drought emergency)\b/i, weight: 16 },
  { id: 'fire', label: 'Major fire', re: /\b(?:fire|blaze)\b[^.]{0,30}\b(?:kills?|killed|tears through|engulfs|guts|rips)\b|\b(?:apartment|building|factory|warehouse|nightclub|hospital)\s+(?:fire|blaze)\b/i, weight: 26 },
  { id: 'outbreak', label: 'Outbreak', re: /\b(?:outbreak|epidemic|pandemic)\b|\bhealth emergency\b|\bquarantine\b|\bvirus (?:spreads|detected)\b/i, weight: 22 },
  { id: 'cyber', label: 'Cyber incident', re: /\bcyber-?attacks?\b|\bransomware\b|\bdata breach\b|\b(?:major|massive|huge|serious|biggest|largest)\s+(?:cyber\s?)?(?:hack|breach|leak)\b|\bhack(?:ers)? (?:steal|stole|leak|expose|breach)\w*|\bblackout\b|\b(?:global|worldwide|nationwide|major|widespread|massive)\s+(?:internet |cloud |power |service )?outages?\b/i, weight: 22 },
  { id: 'power-loss', label: 'Mass power loss', weight: (t) => {
    const m = /(\d{1,3}(?:,\d{3})+|\d+)\s+(?:[a-z]+\s+){0,2}(?:homes|households|customers|properties|people|residents)\s+(?:\w+\s+)?(?:powerless|without (?:power|electricity)|lose power|lost power)\b/i.exec(t);
    const n = m ? Number(m[1].replace(/,/g, '')) : 0;
    return n >= 1_000_000 ? 28 : n >= 100_000 ? 22 : 0;
  } },
  { id: 'trade-controls', label: 'Export controls', re: /\bexport controls?\b|\b(?:restrict(?:s|ing)?|bans?|banning|blocks?|blocking|curbs?)\b[^.]{0,30}\b(?:chips?|semiconductors?|chip exports?|technology exports?)\b/i, weight: 18 },
  { id: 'maritime', label: 'Shipping attack', re: /\b(?:tankers?|ships?|vessels?|cargo ships?|freighters?)\b[^.]{0,30}\b(?:struck|hit by|hitting|attacked|seized|hijacked|sunk|sinks|explod\w+|mines?|torpedo\w*|missiles?)\b/i, weight: 24 },
  { id: 'recall', label: 'Safety recall', re: /\b(?:recalls?|recalled)\b[^.]{0,30}\b(?:million|deaths?|listeria|salmonella|e\. coli)\b/i, weight: 16 },

  // ---- markets and the economy
  {
    id: 'market-move',
    label: 'Market shock',
    weight: (t) => {
      const broad = /\b(?:stocks|markets?|equities|bourses?|indices|index|wall street|bitcoin|crypto\w*|ether|rupee|dollar|yen|pound|sterling|euro|yuan|peso|sensex|nifty|nasdaq|dow|s&p(?: 500)?|ftse|nikkei|dax|hang seng|oil|crude|brent|wti|gold|silver|copper|bonds?|yields?|treasur\w+|gilts?|vix|futures|(?:asian|european|global|world|us|u\.s\.|chinese|indian|japanese|emerging|tech)\s+(?:shares|stocks))\b/i.test(t);
      const single = !broad && /\b(?:shares|stock)\b/i.test(t);
      if (!broad && !single) return 0;
      const severe = /\b(?:crash(?:es|ed)?|plunge[sd]?|plummet\w*|nosedive\w*|collaps\w+|sell-?off|rout|freefall|skyrocket\w*)\b/i.test(t);
      const hard = severe || /\b(?:tumble[sd]?|tank(?:s|ed)?|spike[sd]?|soar(?:s|ed)?|surge[sd]?|jump(?:s|ed)?|slump(?:s|ed)?|sink(?:s)?|sag(?:s|ged)?)\b/i.test(t);
      const soft = /\b(?:falls?|fell|drops?|dropped|slides?|slid|sheds?|rises?|rose|climbs?|gains?|dips?)\b/i.test(t);
      if (!hard && !soft) return 0;
      const amp = /\b(?:record|biggest|worst|largest|steepest|sharpest|all-time|since (?:19|20)\d\d|lowest since|highest since|worst day|best day|historic|panic)\b/i.test(t);
      const pct = Math.max(0, ...[...t.matchAll(/(\d+(?:\.\d+)?)\s?(?:%|percent|per cent)(?!\s*(?:ytd|year|annual\w*|yearly|weekly|monthly|a year|this year|in 20\d\d))/gi)].map((m) => Number(m[1])));
      let w = severe ? 18 : hard ? 12 : 6;
      if (amp) w += 10;
      if (pct >= 10) w += 20;
      else if (pct >= 5) w += 12;
      else if (pct >= 3 && hard) w += 6;
      if (single) w = Math.min(w, 22);
      return Math.min(w, 38);
    },
  },
  { id: 'halt', label: 'Trading halt', re: /\btrading (?:halt|halted|suspended)\b|\bhalts? trading\b|\bsuspends? trading\b|\bcircuit[- ]breakers?\b|\bfreezes? withdrawals\b|\bhalts? withdrawals\b|\bexchange (?:outage|down)\b/i, weight: 34 },
  { id: 'default', label: 'Default or failure', re: /\bdefaults? on\b|\bsovereign default\b|\bdefaults?\b(?= (?:looms|fears|risk))|\bfiles? for (?:chapter 11|bankruptcy|insolvency)\b|\bbankruptcy protection\b|\bgoes? bankrupt\b|\bdeclared insolvent\b|\b(?:bank|lender|exchange|fund|insurer|brokerage)\s+(?:collapses?|collapsed|fails?|failed)\b|\bbank run\b|\brun on (?:the\s+)?banks?\b|\bbailout\b|\bseized by regulators\b/i, weight: 34 },
  { id: 'emergency-policy', label: 'Emergency policy move', re: /\bemergency (?:rate|interest|cut|hike|move|action|meeting|session|measures?|powers?|decree|funding|lending|rescue|stimulus|intervention|summit|talks)\b|\bunscheduled (?:rate|meeting|cut|hike)\b|\bcapital controls\b|\bdevalu\w+|\bcurrency peg\b/i, weight: 30 },
  { id: 'downgrade', label: 'Rating downgrade', re: /\b(?:moody'?s|fitch|s&p global|standard & poor'?s)\b[^.]{0,40}\b(?:downgrad\w+|cuts?|lowers?|strips?)\b|\b(?:downgrad\w+|cuts?|lowers?|strips?)\b[^.]{0,30}\b(?:credit|sovereign)\s+rating\b|\bloses? (?:its )?(?:aaa|top|triple-a)\b/i, weight: 28 },
  {
    id: 'megadeal',
    label: 'Mega deal',
    weight: (t) => {
      const bn = biggestMoneyBn(t);
      if (bn < 10) return 0;
      const deal = /\b(?:acquires?|acquisition|buys?|agrees? to buy|to buy|takeover|merger|merges?|bid for|offer for|takes? private|buyout|spin-?off|split)\b/i.test(t);
      if (!deal) return bn >= 1000 ? 12 : bn >= 100 ? 10 : 0;
      return bn >= 50 ? 34 : bn >= 20 ? 30 : 26;
    },
  },
  { id: 'layoffs', label: 'Mass layoffs', weight: (t) => {
    const m = /\b(?:lay(?:s|ing)? off|layoffs?|job cuts?|cut(?:s|ting)?|eliminat\w+|axes?|slash\w*)\s+(?:about |around |up to |more than |over |nearly )?([\d,]{4,})\b(?: jobs| workers| employees| staff)?|\b([\d,]{4,})\s+(?:jobs|workers|employees)\b[^.]{0,20}\b(?:cut|axed|lost|eliminated)/i.exec(t);
    const n = m ? Number((m[1] || m[2]).replace(/,/g, '')) : 0;
    return n >= 10000 ? 24 : n >= 1000 ? 14 : 0;
  } },
  { id: 'record', label: 'Record', re: /\brecord[- ](?:high|low|loss|losses|drop|fall|plunge|surge|jump)\b|\ball-time (?:high|low)\b|\bbiggest (?:one-day|single-day|daily|weekly) (?:drop|fall|gain|jump|loss)\b/i, weight: 12 },
];

/** Short chips for the rule ids, falling back to the rule's label. */
const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));

function ruleWeight(rule, text) {
  if (typeof rule.weight === 'function') return rule.weight(text) || 0;
  return rule.re.test(text) ? rule.weight : 0;
}

// A headline that hedges, reports an allegation or looks back describes something other than a fresh event.
const HEDGE =
  /\b(?:if|would|could|might|in the event of|threat(?:s|ens?|ening)? of|fears? of|risk of|possible|potential|hypothetical|scenarios?|weigh(?:s|ing)|consider(?:s|ing)|prepares? to|warns? of|accus\w+|alleg\w+|denies|denied|rejects?|rumou?rs?|hoax|drills?|exercises?|simulat\w+|rules? out|ruled out|unlikely)\b|\bclaims?\b(?! responsibility)/i;
const RETROSPECTIVE = /\b(?:survivors?|recalls?|remembers?|anniversary|(?:years?|months?|weeks?) after|looks? back|memorials?|vigils?|tributes?)\b/i;

// Only unambiguous event classes may be read from a summary, and only its first sentence: summaries carry background
// ("the 2011 overthrow of Gaddafi", "the mobilisation of a patient") that must never read as news.
const SUMMARY_RULES = new Set(['deaths', 'attack', 'strike', 'shooting', 'quake', 'transport-crash', 'collapse', 'storm', 'eruption', 'fire', 'hostage']);
const firstSentence = (summary) => {
  const sentence = clean(summary).split(/(?<=[.!?])\s+(?=[A-Z])/)[0] || '';
  return /\b(?:19|20)\d\d\b/.test(sentence) ? '' : sentence.slice(0, 220);
};

function textWeight(rule, title, summary) {
  let w = title ? ruleWeight(rule, title) : 0;
  if (w > 0) {
    if (HEDGE.test(title)) w *= 0.4;
    else if (RETROSPECTIVE.test(title)) w *= 0.45;
  }
  if (summary && SUMMARY_RULES.has(rule.id)) w = Math.max(w, ruleWeight(rule, summary) * 0.5);
  return w;
}

/**
 * Severity of a set of texts: the strongest event class, plus a third of the
 * next distinct one (an attack that killed 14 outranks either alone).
 * Headline matches count fully (less if the headline hedges or looks back),
 * summary matches at half weight.
 * @param {{title?:string, summary?:string}[]} texts
 * @returns {{score:number, top:number, ids:string[], label:string|null}}
 */
export function severityOf(texts) {
  const best = new Map(); // rule id -> weight
  for (const x of texts) {
    const title = clean(x?.title);
    const summary = firstSentence(x?.summary);
    for (const rule of RULES) {
      const w = textWeight(rule, title, summary);
      if (w > (best.get(rule.id) || 0)) best.set(rule.id, w);
    }
  }
  const ranked = [...best.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (!ranked.length) return { score: 0, top: 0, ids: [], label: null };
  const [topId, top] = ranked[0];
  const second = ranked[1]?.[1] || 0;
  const score = Math.min(PARAMS.maxSeverity, Math.round((top + second * 0.33) * 10) / 10);
  return { score, top, ids: ranked.map(([id]) => id), label: RULE_BY_ID.get(topId)?.label || null };
}

/* ------------------------------ surprise vocabulary ------------------------------ */

const SURPRISE_RULES = [
  { w: 10, label: 'Unprecedented', re: /\b(?:unprecedented|first[- ]ever|never before|first time (?:in|since|ever)|first (?:such|known|confirmed)|record-breaking|historic(?:ally)?)\b/i },
  { w: 10, label: 'Sudden', re: /\b(?:abrupt(?:ly)?|sudden(?:ly)?|out of the blue|without warning|overnight|snap (?:election|vote|decision|visit))\b/i },
  { w: 9, label: 'Unexpected', re: /\b(?:unexpected(?:ly)?|surprise(?:s|d)?|stunning(?:ly)?|stuns|stunned|shock(?:s|ed|ing|ingly)?|bombshell|stunner|blindsides?|blindsided|upends?|upended|upset win|against all expectations)\b/i },
  { w: 7, label: 'Emergency', re: /\b(?:emergency|urgent|unscheduled|crisis talks)\b/i },
  { w: 7, label: 'Early exit', re: /\b(?:step(?:s|ping)? down early|early (?:exit|departure|resignation)|to quit early|ahead of schedule)\b/i },
  { w: 6, label: 'Breaking', re: /^(?:breaking|just in|developing|urgent|alert)\b|\bbreaking news\b/i },
  { w: 5, label: 'Dramatic', re: /\b(?:dramatic(?:ally)?|extraordinary|staggering|massive|major)\b/i },
];

/**
 * How unexpected a set of headlines reads (0-14). The strongest cue counts
 * fully, a second distinct cue a third more.
 */
export function surpriseOf(texts) {
  const hits = new Map();
  for (const x of texts) {
    const title = clean(x?.title);
    if (!title) continue;
    for (const r of SURPRISE_RULES) if (r.re.test(title) && r.w > (hits.get(r.label) || 0)) hits.set(r.label, r.w);
  }
  const ranked = [...hits.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (!ranked.length) return { score: 0, label: null };
  return { score: Math.min(PARAMS.maxSurprise, ranked[0][1] + (ranked[1] ? ranked[1][1] / 3 : 0)), label: ranked[0][0] };
}

/* ------------------------------------ signals ------------------------------------ */

/** Points for how recently the story was first reported (negative once it is old news). */
export function freshnessOf(ageH) {
  const h = Math.max(0, Number(ageH) || 0);
  if (h <= 1) return 18;
  if (h <= 3) return 15;
  if (h <= 6) return 11;
  if (h <= 12) return 6;
  if (h <= PARAMS.continuingAfterH) return 2;
  return -Math.min(30, 12 + (h - PARAMS.continuingAfterH) / 2);
}

const BREADTH_POINTS = [0, 0, 9, 16, 21, 25, 28];
export const breadthPoints = (b) => BREADTH_POINTS[Math.min(BREADTH_POINTS.length - 1, Math.max(0, Math.round(b) || 0))];

/** Independent outlets (syndicated copies and repeats removed), earliest report first. */
export function independentReports(cluster) {
  const arts = Array.isArray(cluster.articles) ? cluster.articles : [];
  const synd = new Set(cluster.syndicated || []);
  const first = new Map(); // outlet key -> { name, at }
  for (const a of arts) {
    if (synd.has(a.id)) continue;
    const name = a.sourceName || a.source?.name || (typeof a.source === 'string' ? a.source : '');
    if (!name) continue;
    const key = outletKey(name);
    const at = Number.isFinite(a.publishedAt) ? a.publishedAt : cluster.earliestAt;
    const cur = first.get(key);
    if (!cur || at < cur.at) first.set(key, { name, at });
  }
  return [...first.values()].sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
}

/** Velocity points and the facts behind them. */
export function velocityOf(cluster, now) {
  const reports = independentReports(cluster);
  const breadth = Math.max(Number(cluster.breadth) || 0, reports.length, 1);
  const recent = reports.filter((r) => now - r.at <= PARAMS.recentWindowMs && r.at <= now);
  // Outlets that are still adding reports right now count even when their first report is older.
  const arts = Array.isArray(cluster.articles) ? cluster.articles : [];
  const recentKeys = new Set(
    arts.filter((a) => Number.isFinite(a.publishedAt) && now - a.publishedAt <= PARAMS.recentWindowMs && a.publishedAt <= now).map((a) => outletKey(a.sourceName || a.source?.name || ''))
  );
  const recentOutlets = Math.max(recent.length, recentKeys.size);
  const firstN = reports.slice(0, Math.min(breadth, reports.length));
  const spanMin = firstN.length >= 2 ? Math.round((firstN[firstN.length - 1].at - firstN[0].at) / MIN) : 0;
  let points = breadthPoints(breadth);
  if (recentOutlets >= 4) points += 4;
  else if (recentOutlets >= 2) points += 2;
  if (breadth >= 3 && reports.length >= 3 && reports[2].at - reports[0].at <= 90 * MIN) points += 3;
  return { points: Math.min(31, points), breadth, recentOutlets, spanMin, reports };
}

const significanceOf = (rank) => Math.round(Math.min(1, Math.max(0, ((Number(rank) || 0) - 55) / 45)) * 14 * 10) / 10;

/* ---------------------------------- scoring ---------------------------------- */

/** Decide the lead headline: the cluster's own title unless that article is excluded. */
function usableArticles(cluster) {
  const arts = Array.isArray(cluster.articles) && cluster.articles.length ? cluster.articles : [{ title: cluster.title, sourceName: cluster.sources?.[0], publishedAt: cluster.earliestAt, summary: '' }];
  return arts.filter((a) => !exclusionReason(a.title, a.summary));
}

const relTime = (ms) => {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  const h = ms / HOUR;
  return h < 10 ? `${Math.round(h * 10) / 10} h`.replace('.0 ', ' ') : `${Math.round(h)} h`;
};

/**
 * Score one cluster. Returns null when it may never alert (excluded, or no
 * impact), else every component and the final 0-100 score.
 * @param {object} cluster
 * @param {number} now ms
 */
export function scoreCluster(cluster, now = Date.now()) {
  if (!cluster || !cluster.id) return null;
  const usable = usableArticles(cluster);
  if (!usable.length) return null;
  const leadIsUsable = !exclusionReason(cluster.title, cluster.articles?.[0]?.summary);
  const lead = leadIsUsable ? { title: cluster.title, summary: cluster.articles?.[0]?.summary } : usable[0];
  const earliest = Number.isFinite(cluster.earliestAt) && cluster.earliestAt > 0 ? Math.min(cluster.earliestAt, now) : now;
  const latest = Number.isFinite(cluster.latestAt) && cluster.latestAt > 0 ? Math.min(cluster.latestAt, now) : earliest;
  const ageH = (now - earliest) / HOUR;
  const continuing = ageH > PARAMS.continuingAfterH;

  // Judge the story on its usable members only: an opinion piece in the cluster must not lend severity.
  let texts = leadIsUsable ? [{ title: cluster.title, summary: cluster.articles?.[0]?.summary, publishedAt: latest }, ...usable] : usable;
  // A continuing story is judged on what is NEW: only its latest reports can carry the event, otherwise
  // yesterday's attack inside a cluster that is now about a ceasefire would alert again today.
  if (continuing) texts = texts.filter((a) => Number.isFinite(a.publishedAt) && now - a.publishedAt <= PARAMS.recentSeverityWindowMs && a.publishedAt <= now);

  const sev = severityOf(texts);
  const sur = surpriseOf(texts);
  const vel = velocityOf(cluster, now);

  // No event, no alert: a story needs severity of its own, surprise alone is not an event.
  if (sev.score < PARAMS.minSeverity || sev.score + 1.5 * sur.score < PARAMS.impactGate) return null;

  // Escalating: an old story whose newest reports, from several outlets, carry a severe event.
  const inEscalationWindow = new Set(
    (cluster.articles || []).filter((a) => Number.isFinite(a.publishedAt) && now - a.publishedAt <= PARAMS.escalationWindowMs && a.publishedAt <= now).map((a) => outletKey(a.sourceName || a.source?.name || ''))
  ).size;
  const escalating = continuing && inEscalationWindow >= 3 && (sev.score >= 28 || sur.score >= 9);
  let fresh = freshnessOf(ageH);
  if (escalating) fresh = 2;

  const sig = significanceOf(cluster.score);
  let raw = sev.score + sur.score + fresh + vel.points + sig;
  let cap = 100;
  if (vel.breadth < 2) cap = PARAMS.singleOutletCap;
  else if (vel.breadth < PARAMS.criticalMinOutlets) cap = TIER_MIN_SCORE.critical - 1;
  if (sev.top < PARAMS.criticalMinTopSeverity) cap = Math.min(cap, TIER_MIN_SCORE.critical - 1);
  const score = Math.max(0, Math.min(cap, Math.round(raw)));

  return {
    score,
    parts: { severity: sev.score, surprise: sur.score, freshness: fresh, velocity: vel.points, significance: sig },
    severity: sev,
    surprise: sur,
    velocity: vel,
    ageH,
    lastH: (now - latest) / HOUR,
    escalating,
    lead,
    earliest,
    latest,
  };
}

/* ------------------------------ alert construction ------------------------------ */

const topicLabel = (id) => topicById(id)?.label || null;

function listNames(names) {
  const n = names.length;
  if (n <= 1) return names[0] || '';
  if (n === 2) return `${names[0]} and ${names[1]}`;
  if (n === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${n - 2} other outlets`;
}

/** A factual one-liner built only from the cluster's own facts (never invented). */
export function templateWhy(cluster, s, now) {
  const names = s.velocity.reports.map((r) => r.name);
  const since = relTime(Math.max(MIN, now - s.earliest));
  let head;
  if (s.velocity.breadth >= 2) {
    const span = s.velocity.spanMin;
    const where = span > 0 && span <= 240 ? ` within ${relTime(span * MIN)}` : '';
    head = `Confirmed by ${listNames(names)}${where}; first reported ${since} ago.`;
  } else {
    head = `Reported by ${names[0] || cluster.sources?.[0] || 'one outlet'}, first seen ${since} ago and not yet widely confirmed.`;
  }
  const topics = (cluster.topics || []).map(topicLabel).filter(Boolean).slice(0, 2);
  const tail = topics.length ? ` Touches ${topics.join(' and ')}.` : '';
  return clip(head + tail, PARAMS.maxWhy);
}

function whyFromIntel(intel) {
  if (!intel) return null;
  let w = intel.whyItMatters;
  if (Array.isArray(w)) w = w.map((x) => (typeof x === 'string' ? x : x?.text)).find((x) => typeof x === 'string' && x.trim());
  if (typeof w !== 'string' || !w.trim()) return null;
  return clip(w, PARAMS.maxWhy);
}

function reasonsFor(s, now) {
  const out = [];
  const v = s.velocity;
  if (v.breadth >= 2) out.push(v.spanMin > 0 && v.spanMin <= 180 ? `${v.breadth} outlets in ${relTime(v.spanMin * MIN)}` : `${v.breadth} outlets`);
  if (s.escalating) out.push('Escalating');
  else out.push(`First reported ${relTime(Math.max(MIN, now - s.earliest))} ago`);
  if (s.severity.label) out.push(s.severity.label);
  if (s.surprise.label && s.surprise.score >= 7) out.push(s.surprise.label);
  return out.slice(0, 4);
}

/** Alert-grade facts for one cluster, or null when it is not alert-worthy. */
function alertFor(cluster, now, { intelFor } = {}) {
  const s = scoreCluster(cluster, now);
  if (!s) return null;
  const tier = tierFor(s.score);
  if (!tier) return null;
  const ed = cluster.edition === 'finance' ? 'finance' : 'geopolitics';
  const stored = typeof intelFor === 'function' ? safe(() => intelFor(cluster)) : null;
  const alert = {
    id: cluster.id,
    kind: 'story',
    tier,
    score: s.score,
    title: clip(s.lead.title, PARAMS.maxTitle),
    why: whyFromIntel(stored) || templateWhy(cluster, s, now),
    reasons: reasonsFor(s, now),
    topics: Array.isArray(cluster.topics) ? [...cluster.topics] : [],
    edition: ed,
    clusterId: cluster.id,
    outlets: s.velocity.breadth,
    sources: s.velocity.reports.map((r) => r.name).slice(0, 4),
    firstSeenAt: s.earliest,
    updatedAt: s.latest,
    url: `/story/${encodeURIComponent(cluster.id)}?edition=${ed}&from=alert&aid=${encodeURIComponent(cluster.id)}`,
  };
  ENTITIES.set(alert, new Set((cluster.entities || []).slice(0, 6).map((e) => String(e).toLowerCase())));
  return alert;
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

/* ----------------------------------- dedupe ----------------------------------- */

const STOP = new Set('the and for with from that this will after over into amid says said new its has have are was were not but about than more less out off who what when where why how his her their they them you your our all any can may could would should been being also just only still very much many most some such'.split(' '));

export function titleTokens(title) {
  return new Set(
    clean(title)
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(' ')
      .filter((w) => w.length >= 3 && !STOP.has(w))
  );
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

// The story's entities, kept beside (not inside) the contract-shaped alert.
const ENTITIES = new WeakMap();

/** Two alerts about different places or actors are different stories however alike their headlines read. */
const sameSubject = (a, b) => {
  const x = ENTITIES.get(a);
  const y = ENTITIES.get(b);
  if (!x?.size || !y?.size) return true;
  for (const e of x) if (y.has(e)) return true;
  return false;
};

/** Keep the higher-scored of near-identical alerts (the same story seen in both editions). */
export function dedupeAlerts(alerts, threshold = PARAMS.dedupeJaccard) {
  const ordered = [...alerts].sort(compareAlerts);
  const kept = [];
  const toks = [];
  for (const a of ordered) {
    const t = titleTokens(a.title);
    const dup = kept.some((k, i) => k.id === a.id || (k.kind === a.kind && jaccard(t, toks[i]) >= threshold && sameSubject(a, k)));
    if (dup) continue;
    kept.push(a);
    toks.push(t);
  }
  return kept;
}

/** Score desc, then most recently updated, then id: a total order, so output never depends on input order. */
export function compareAlerts(a, b) {
  return b.score - a.score || b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/* ------------------------------------ entry ------------------------------------ */

/**
 * Detect alert-worthy stories.
 *
 * @param {object[]} clusters  clusters from getEditionBrief(edition).clusters (any editions)
 * @param {{now?:number, edition?:string, intelFor?:(cluster:object)=>({whyItMatters?:any}|null)}} [opts]
 *   `edition` restricts to one edition; `intelFor` supplies stored story intelligence for `why`.
 * @returns {object[]} Alert[] sorted by score desc, only >= notable
 */
export function detectStoryAlerts(clusters, { now = Date.now(), edition, intelFor } = {}) {
  const list = (Array.isArray(clusters) ? clusters : []).filter((c) => !edition || c.edition === edition);
  const alerts = [];
  for (const c of list) {
    const a = safe(() => alertFor(c, now, { intelFor }));
    if (a) alerts.push(a);
  }
  return dedupeAlerts(alerts);
}
