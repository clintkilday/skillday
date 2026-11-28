'use strict';
// Sets up the scripted opening for tutorial mode. The coach in the browser walks the player
// through these exact cards:
//   stockpile top 1 -> play it on an empty build pile
//   hand 2, 3       -> build up
//   stockpile now 5 -> the pile needs 4, so play the Wild as 4, then the 5 from the stockpile
//   hand 9, 6       -> 6 fits (optional); discard the 9 to end the turn
// After that it's a normal (short) game against an easy computer player.

const { WILD } = require('./game');

const TUTORIAL_STOCK = 8; // short stockpile so the first game is quick
const BOT_STOCK = 14;

function take(game, value) {
  const i = game.draw.lastIndexOf(value);
  if (i === -1) return value; // deck could be custom-built without it; just conjure the card
  return game.draw.splice(i, 1)[0];
}

function rigTutorial(game, humanId) {
  const human = game.players.find((p) => p.id === humanId);
  const bot = game.players.find((p) => p.id !== humanId);
  // Put everything dealt back in the deck.
  for (const p of game.players) {
    game.draw.push(...p.hand.splice(0), ...p.stock.splice(0));
  }
  // Human: stockpile with 1 on top, then 5 underneath; the rest random.
  const filler = [];
  for (let i = 0; i < TUTORIAL_STOCK - 2; i++) filler.push(game.draw.splice(Math.floor(game.rng() * game.draw.length), 1)[0]);
  const five = take(game, 5);
  const one = take(game, 1);
  human.stock = [...filler, five, one]; // last element is the top card
  human.hand = [take(game, 2), take(game, 3), take(game, WILD), take(game, 9), take(game, 6)];
  // Bot: a longer stockpile so the learner has a good chance of winning their first game.
  bot.stock = game.draw.splice(0, BOT_STOCK);
  // No 1s or wilds on top of the bot's stockpile, so it doesn't grab the empty piles first.
  for (let guard = 0; guard < 20 && bot.stock.length && (bot.stock[bot.stock.length - 1] === 1 || bot.stock[bot.stock.length - 1] === WILD); guard++) {
    game.draw.unshift(bot.stock.pop());
    bot.stock.unshift(game.draw.pop());
  }
  game.turn = game.players.indexOf(human);
  game.log = ['Tutorial started.', `${human.name}'s turn.`];
}

module.exports = { rigTutorial, TUTORIAL_STOCK };
