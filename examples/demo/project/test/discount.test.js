import assert from "node:assert/strict";
import { test } from "node:test";
import { discount } from "../src/discount.js";

test("nine items pay full price", () => assert.equal(discount(9, 100), 900));
test("the tenth item earns ten percent off", () => assert.equal(discount(10, 100), 900));
