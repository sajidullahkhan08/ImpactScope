#include "shapes.hpp"

namespace geo {

Shape::Shape(double scale) : scale_(scale) {}

double Shape::area() const {
  return 0.0;
}

double Shape::scaled_area() const {
  return area() * scale_;
}

Circle::Circle(double radius) : Shape(1.0), radius_(radius) {}

double Circle::area() const {
  return circle_area(radius_);
}

double Circle::describe() const {
  return 1.0;
}

}  // namespace geo
