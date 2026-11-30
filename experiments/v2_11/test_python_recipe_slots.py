import unittest

from python_recipe_slots import Slot, validate


class SlotStructureTest(unittest.TestCase):
    def test_scoped_scalar_splice_with_utf8_prefix(self):
        base = 'π = 2\nanswer = π + 3 * 5\n'.encode()
        start = base.index(b'3')
        validate(base, base[:start] + b'18' + base[start+1:], [Slot(start, start+1, 'Constant', '18')], feature_minor=11)

    def test_operator_binding_changes_outside_the_slot_are_invalid(self):
        base = b'answer = left + 3 * 4\n'
        start = base.index(b'3')
        end = base.index(b'4') + 1
        candidate = base[:start] + b'3 + 4' + base[end:]
        with self.assertRaises(ValueError):
            validate(base, candidate, [Slot(start, end, 'BinOp', '3 + 4')], feature_minor=11)

    def test_indent_cannot_move_another_statement_into_the_slot(self):
        base = b'if flag:\n    x = 1\ny = 2\n'
        start = base.index(b'x = 1')
        end = start + len(b'x = 1')
        candidate = base[:start] + b'x = 3\n    y = 2' + base[end:]
        with self.assertRaises(ValueError):
            validate(base, candidate, [Slot(start, end, 'Assign', 'x = 3\n    y = 2')], feature_minor=11)
