// A scan that lost the database half way left its card finished without its WIP stock,
// and the second try said "already done". Now the card and all it posts are stored
// together or not at all, on every way a card is finished (_scan-whole-tests.mjs).
import { testPart } from "./_scan-whole-tests.mjs";

testPart(3);
