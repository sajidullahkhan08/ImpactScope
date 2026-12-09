#pragma once

#include "geometry.hpp"

namespace geo {

class Shape {
 public:
  explicit Shape(double scale);
  virtual ~Shape() = default;
  virtual double area() const;
  double scaled_area() const;

 protected:
  double scale_;
};

class Circle : public Shape {
 public:
  explicit Circle(double radius);
  double area() const override;
  double describe() const;

 private:
  double radius_;
};

}  // namespace geo
