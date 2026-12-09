"""Geometry helpers used by the Python dependency fixture."""

import math


def square_area(side):
    return side * side


def circle_area(radius):
    return math.pi * radius * radius


def scaled_area(base, factor):
    return circle_area(base) * factor
