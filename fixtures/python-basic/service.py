"""Report service used by the Python dependency fixture."""

from geometry import scaled_area, square_area
from shapes import Circle, Shape


class ReportService:
    def __init__(self, precision):
        self.precision = precision

    def build_report(self, side, radius):
        circle = Circle(radius)
        square = square_area(side)
        scaled = scaled_area(side, self.precision)
        return {
            "circle": circle.area(),
            "square": square,
            "scaled": scaled,
            "label": circle.describe(),
        }

    def summarize(self, report):
        return "circle=" + str(report["circle"])
