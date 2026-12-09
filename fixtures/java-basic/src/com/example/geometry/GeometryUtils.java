package com.example.geometry;

public final class GeometryUtils {
    private GeometryUtils() {
    }

    public static double circleArea(double radius) {
        return Math.PI * radius * radius;
    }

    public static double squareArea(double side) {
        return side * side;
    }
}
