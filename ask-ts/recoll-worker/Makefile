CXXFLAGS ?= -O2
OUTPUT ?= ask-recoll-worker

$(OUTPUT): recoll_worker.cpp
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -std=c++17 -Wall -Wextra -o "$@" "$<" $(LDFLAGS) -lrecoll -lxapian
