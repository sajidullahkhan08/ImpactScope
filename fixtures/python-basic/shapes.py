"""Shape hierarchy used by the Python dependency fixture."""

from geometry import circle_area


class Shape:
    def __init__(self, name):
        self.name = name

    def describe(self):
        return "shape:" + self.name


class Circle(Shape):
    def __init__(self, radius):
        super().__init__("circle")
        self.radius = radius

    def area(self):
        return circle_area(self.radius)

    def describe(self):
        return super().describe() + ":area"
