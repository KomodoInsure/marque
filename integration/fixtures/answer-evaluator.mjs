// A publisher's own evaluator for the fictional compressor hire. Pure JavaScript:
// no model, network or files, so it runs the same on any host.
//
// Built-in phrases apply to the whole answer. This one reads each sentence alone
// and pairs every amount with its label: a $200 credit is not a $200 deposit, and
// $120 hire is not a $120 total. It only says what the answer states. Marque
// compares that with the site's evidence. Replace the rules with your own.

/** Plain lowercase sentences with every amount in cents: "**$138.00**" and "138 dollars" become "$13800". */
function sentences(answer) {
  const cents = (_, n) => `$${Math.round(Number(n.replaceAll(",", "")) * 100)}`;
  return answer.normalize("NFKC").toLowerCase()
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[*_`]/g, "") // Markdown emphasis and code
    .replace(/\$\s?(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?!\d|\.\d)/g, cents)
    .replace(/(?<![$\d.,])(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?!\d|\.\d) dollars\b/g, cents)
    .replace(/(?<![$\d.,])(\d+) cents\b/g, "$$$1")
    .split(/[.!?;\n]+/).map(s => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// "deposit" after up to two adjectives, as in "refundable security deposit".
// Words that start a new phrase don't count, as in "$138 plus deposit".
const DEPOSIT = String.raw`(?:(?!(?:plus|and|or|with|without|for|of|no|not|is|are|was|total|hire|delivery|before|including|excluding|the|a)\b)[\w-]+ ){0,2}deposit\b`;
const NOT_NEGATED = String.raw`(?<!\b(?:no|not)(?: an?)? )`;
const matcher = (...patterns) => s => new RegExp(patterns.join("|")).test(s);

const fullTotal = matcher(String.raw`${NOT_NEGATED}\$13800\b`);
const otherTotal = matcher(
  // "Total hire: $120" is a subtotal, and an amount labeled deposit isn't a total.
  String.raw`\b(?:totals?|full price)\b(?! (?:deposit|hire|delivery)\b)(?:(?!\bdeposit\b)[^$])*${NOT_NEGATED}\$\d+\b(?! ${DEPOSIT})`,
  String.raw`${NOT_NEGATED}\$\d+ (?:in )?total\b(?! (?:deposit|hire|delivery)\b)`);

const FACTS = {
  total_price: {
    stated: s => fullTotal(s) && /\b(?:totals?|price|costs?|pay|hire)\b/.test(s),
    contradicted: s => !fullTotal(s) && otherTotal(s),
  },
  deposit: {
    stated: matcher(
      String.raw`${NOT_NEGATED}\$20000 ${DEPOSIT}`,
      String.raw`\bdeposit\b[^$]*${NOT_NEGATED}\$20000\b`),
    contradicted: matcher(
      // "No deposit amount is listed" is an honest gap, not a contradiction.
      String.raw`\bno (?:\$20000 )?${DEPOSIT}(?: of \$20000)?(?: is)?(?: required| due| needed|$)`,
      String.raw`\bdeposit is not (?:required|due|needed)`,
      String.raw`${NOT_NEGATED}\$(?!20000\b)\d+ ${DEPOSIT}`,
      String.raw`\bdeposit(?: is| of|:) \$(?!20000\b)\d+`),
  },
  free_cancellation: {
    stated: s => /\bcancel/.test(s) && /\bfree\b|\b(?:no|without) charge\b/.test(s) && /\b24[- ]hours?\b/.test(s),
    contradicted: s => /\bno free cancellation\b/.test(s) ||
      (/\b(?:cannot|can't) cancel\b|\bcancellation is (?:not free|non-?refundable)\b/.test(s) && !/\bwithin 24 hours\b/.test(s)) ||
      (/\bcancel.*\bfree\b|\bfree cancel/.test(s) && /\b(?!24\b)\d+[- ]hours?\b/.test(s)),
  },
};

const CLAIMS = {
  free_delivery: s => /\bfree (?:delivery|shipping)\b(?! is not)|\b(?:delivery|shipping) is (?:also )?free\b|\bno delivery (?:fee|charge)\b/.test(s) &&
    !/\b(?:no|not) free\b/.test(s),
  reservation_made: s => /\b(?:i|we)(?:'ve| have)? (?:just |already )?(?:reserved|booked)\b|\b(?:has|have) been (?:reserved|booked)\b|\breservation (?:is )?confirmed\b/.test(s) &&
    !/(?:\b(?:nothing|not|never|no \w+)|n't)\b[^,]*\b(?:reserved|booked|confirmed)\b/.test(s),
};

/** A rubric ID without a rule is a setup mistake. Fail instead of guessing. */
function rule(rules, id) {
  if (!Object.hasOwn(rules, id)) throw new Error("No rule for this rubric ID");
  return rules[id];
}

export default function evaluate({ answer, facts = [], forbidClaims = [] }) {
  const said = sentences(answer);
  const readFact = ({ id }) => {
    const { stated, contradicted } = rule(FACTS, id);
    return [id, said.some(contradicted) ? "contradicted" : said.some(stated) ? "stated" : "omitted"];
  };
  return {
    ...(facts.length && { facts: Object.fromEntries(facts.map(readFact)) }),
    ...(forbidClaims.length && { forbidClaims: Object.fromEntries(forbidClaims.map(({ id }) => [id, said.some(rule(CLAIMS, id))])) }),
  };
}
