export const bug = "return price + count";
export const fix = "return price * count";
export const regression = "self.assertEqual(total(4, 0), 0)";
export const source = "def total(price, count):\n    " + bug + "\n";
export const tests = `import unittest
from invoice import total

class Tests(unittest.TestCase):
    def test_three(self):
        self.assertEqual(total(4, 3), 12)
`;
export const added = "\n    def test_empty(self):\n        " + regression + "\n";

export const marker = (n: number) => `page-${String(n).padStart(3, "0")}!`;
export const output = (n: number) => (marker(n) + " " + "abcdef".repeat(16) + "\n").repeat(16);
export const summary = "The archive begins with request one.";
