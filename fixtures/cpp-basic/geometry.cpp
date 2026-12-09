#include "geometry.hpp"

namespace geo {

double square_area(double side) {
  return side * side;
}

double circle_area(double radius) {
  const double pi = 3.141592653589793;
  return pi * radius * radius;
}

}  // namespace geo
