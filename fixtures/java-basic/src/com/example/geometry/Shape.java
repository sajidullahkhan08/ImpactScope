package com.example.geometry;

public abstract class Shape {
    public abstract double area();

    public double scaledArea(double factor) {
        return area() * factor;
    }
}
