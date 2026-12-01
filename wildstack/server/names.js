'use strict';
// Blocks offensive player names (usernames, first names and table names).
//
// Names are normalised first (lower case, look-alike characters and leetspeak undone, separators
// removed, repeated letters squeezed) so "B.1.t.c.h" and "biiitch" are caught. Short words that
// often appear inside harmless names only match on their own (as a whole word), which avoids
// blocking names like "Scunthorpe", "Cassandra" or "Dickens".
//
// Extra words can be added with BLOCKED_NAME_WORDS (comma-separated) without a code change.

// Matched anywhere in the squeezed name.
const ANYWHERE = [
  'fuck', 'fuk', 'fck', 'shit', 'bitch', 'cunt', 'nigger', 'nigga', 'faggot', 'fagot', 'retard', 'whore', 'slut',
  'rapist', 'nazi', 'hitler', 'kkk', 'wanker', 'twat', 'bollock', 'asshole', 'arsehole', 'molest', 'paedo',
  'dildo', 'penis', 'vagina', 'porn', 'pussy', 'blowjob', 'handjob', 'cumshot', 'jizz', 'tranny',
  'kike', 'wetback', 'beaner', 'raghead', 'towelhead', 'motherf', 'killyourself',
];
// Only as a whole word (separated by spaces, digits, _ or -, or camelCase), because they hide inside normal words.
const WHOLE_WORD = ['ass', 'arse', 'cum', 'dick', 'cock', 'fag', 'tit', 'tits', 'piss', 'prick', 'sex', 'nob', 'knob', 'homo', 'jap', 'paki', 'nig', 'cuck',
  'rape', 'pedo', 'spic', 'coon', 'chink', 'dyke', 'boner', 'gook', 'kys', 'wank'];
// Harmless words that contain one of the words above; they're taken out before checking.
const ALLOW = ['scunthorpe', 'therapist', 'grape', 'drape', 'scrape', 'torpedo', 'speedo', 'penistone', 'shiitake', 'shitake', 'cockburn', 'hancock', 'peacock', 'cockatoo', 'cockpit',
  'pussycat', 'pussywillow', 'raccoon', 'cocoon', 'tycoon', 'nazir', 'arsenal', 'assassin', 'classic', 'bassist', 'cassandra', 'sussex', 'essex', 'middlesex'];

const LOOKALIKE = { 0: 'o', 1: 'i', 2: 'z', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g', '@': 'a', $: 's', '!': 'i', '|': 'i', '+': 't', '€': 'e', '£': 'l' };

function extraWords() {
  return String(process.env.BLOCKED_NAME_WORDS || '').split(',').map((w) => w.trim().toLowerCase()).filter((w) => w.length >= 3);
}

function deLeet(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '') // accents
    .toLowerCase()
    .replace(/[0-9@$!|+€£]/g, (c) => LOOKALIKE[c] || c);
}
const squeeze = (s) => s.replace(/[^a-z]/g, '').replace(/(.)\1+/g, '$1');

/** True if a name contains an offensive word. */
function isOffensiveName(name) {
  let raw = deLeet(name);
  for (const ok of ALLOW) raw = raw.split(ok).join(' ');
  const joined = raw.replace(/[^a-z]/g, '');
  const squeezed = squeeze(raw);
  const anywhere = [...ANYWHERE, ...extraWords()];
  // (Squeezed matching only for longer words: "kkk" squeezes to "k", which is in lots of names.)
  if (anywhere.some((w) => joined.includes(w) || (squeeze(w).length >= 4 && squeezed.includes(squeeze(w))))) return true;
  // Whole words: split camelCase first, then undo leetspeak, then split on anything that isn't a letter.
  let spaced = String(name || '').replace(/([a-z])([A-Z])/g, '$1 $2');
  spaced = deLeet(spaced);
  for (const ok of ALLOW) spaced = spaced.split(ok).join(' ');
  const words = spaced.split(/[^a-z]+/).map(squeeze).filter(Boolean);
  return words.some((w) => WHOLE_WORD.some((bad) => w === squeeze(bad) || w === squeeze(bad) + 's'));
}

const NAME_MESSAGE = "That name isn't allowed. Please choose a different one.";

module.exports = { isOffensiveName, NAME_MESSAGE };
