cmake_minimum_required(VERSION 3.20)
project(ImpactScopeNative LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

add_library(impactgraph INTERFACE)
target_include_directories(impactgraph INTERFACE ${CMAKE_CURRENT_SOURCE_DIR}/include)

if(MSVC)
  target_compile_options(impactgraph INTERFACE /W4 /permissive-)
else()
  target_compile_options(impactgraph INTERFACE -Wall -Wextra -Wpedantic)
endif()

add_executable(impactscope-engine src/engine.cpp)
target_link_libraries(impactscope-engine PRIVATE impactgraph)
if(WIN32)
  target_compile_definitions(impactscope-engine PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
endif()

add_executable(impactgraph-tests tests/test_impactgraph.cpp)
target_link_libraries(impactgraph-tests PRIVATE impactgraph)

add_executable(impactgraph-example examples/example.cpp)
target_link_libraries(impactgraph-example PRIVATE impactgraph)

enable_testing()
add_test(NAME impactgraph-unit COMMAND impactgraph-tests)
add_test(NAME impactgraph-example COMMAND impactgraph-example)

if(MSVC)
  target_compile_options(impactscope-engine PRIVATE /utf-8)
  target_compile_options(impactgraph-tests PRIVATE /utf-8)
  target_compile_options(impactgraph-example PRIVATE /utf-8)
endif()
