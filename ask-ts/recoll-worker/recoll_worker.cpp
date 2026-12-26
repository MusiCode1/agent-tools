#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <filesystem>
#include <iostream>
#include <limits>
#include <optional>
#include <memory>
#include <stdexcept>
#include <system_error>
#include <vector>

#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>

#include <nlohmann/json.hpp>
#include <recoll/plaintorich.h>
#include <recoll/rclconfig.h>
#include <recoll/rcldb.h>
#include <recoll/rcldoc.h>
#include <recoll/rclinit.h>
#include <recoll/rclquery.h>
#include <recoll/searchdata.h>
#include <recoll/wasatorcl.h>
#include <xapian.h>

namespace fs = std::filesystem;
using Json = nlohmann::json;

namespace {

class ReadLock {
public:
    explicit ReadLock(const fs::path& path) {
        fd_ = open(path.c_str(), O_RDONLY | O_CLOEXEC);
        if (fd_ == -1) {
            if (errno == ENOENT) return;
            throw std::system_error(errno, std::generic_category(), "open reader lock");
        }
        while (flock(fd_, LOCK_SH) == -1) {
            if (errno == EINTR) continue;
            const int error = errno;
            close(fd_);
            throw std::system_error(error, std::generic_category(), "lock index generation");
        }
    }

    ~ReadLock() {
        if (fd_ != -1) close(fd_);
    }

    ReadLock(const ReadLock&) = delete;
    ReadLock& operator=(const ReadLock&) = delete;
    bool held() const { return fd_ != -1; }

private:
    int fd_ = -1;
};

int integer(const Json& request, const char* key, int fallback, int minimum) {
    auto field = request.find(key);
    if (field == request.end()) return fallback;
    if (!field->is_number_integer() || *field < minimum ||
        *field > std::numeric_limits<int>::max()) {
        throw std::invalid_argument(std::string("invalid ") + key);
    }
    return field->get<int>();
}

Json field_value(Rcl::Db& db, Rcl::Doc& doc, const std::string& field) {
    static const std::pair<const char*, std::string Rcl::Doc::*> builtins[] = {
        {"url", &Rcl::Doc::url}, {"ipath", &Rcl::Doc::ipath}, {"mtype", &Rcl::Doc::mimetype},
        {"fmtime", &Rcl::Doc::fmtime}, {"dmtime", &Rcl::Doc::dmtime}, {"origcharset", &Rcl::Doc::origcharset},
        {"fbytes", &Rcl::Doc::fbytes}, {"dbytes", &Rcl::Doc::dbytes}, {"sig", &Rcl::Doc::sig},
        {"text", &Rcl::Doc::text},
    };
    for (const auto& [name, member] : builtins) {
        if (field == name) return doc.*member;
    }
    if (field == "mtime") return doc.dmtime.empty() ? doc.fmtime : doc.dmtime;
    if (field == "size") return doc.dbytes.empty() ? doc.fbytes : doc.dbytes;
    if (field == "xdocid") return std::to_string(doc.xdocid);
    if (field == "rcludi") return db.fetchUdi(doc);
    const auto value = doc.meta.find(field);
    return value == doc.meta.end() ? Json(nullptr) : Json(value->second);
}

Json snippets(Rcl::Query& query, const Rcl::Doc& doc, int maxoccs, int ctxwords) {
    PlainToRich plain;
    std::vector<Rcl::Snippet> matches;
    query.makeDocAbstract(doc, &plain, matches, maxoccs, ctxwords);
    auto result = Json::array();
    for (const auto& snippet : matches) {
        // The Python binding reports the Recoll page number as the first entry.
        result.push_back({snippet.page, snippet.term, snippet.snippet});
    }
    return result;
}

class Worker {
public:
    Json dispatch(const Json& request) {
        const auto operation = request.at("op").get<std::string>();
        if (operation == "end") {
            if (!leased_) throw std::invalid_argument("no open lease");
            if (!immutable_) db_.reset();
            leased_.reset();
            reader_.reset();
            return {{"ok", true}};
        }
        if (operation == "begin" && leased_) throw std::invalid_argument("lease already open");
        std::unique_ptr<ReadLock> lock;
        const auto path = leased_ ? *leased_ : resolve_index(request, lock);
        if (operation == "begin") {
            immutable_ = lock && lock->held() && path.parent_path().filename() == "ask-generations";
            reader_ = std::move(lock);
            if (!immutable_) db_.reset();
            leased_ = path;
            return {{"ok", true}, {"resolved_confdir", path.string()}};
        }

        open_index(path);
        if (operation == "open") return {{"ok", true}, {"confdir", path.string()}};
        if (operation == "term_match") return term_match(request);
        if (operation != "query" && operation != "xquery" && operation != "snippets" && operation != "details") {
            throw std::invalid_argument("unknown operation");
        }

        const auto expression = request.at("expr").get<std::string>();
        const int stemming = integer(request, "stemming", 1, 0);
        if (stemming > 1 || expression.find('\0') != std::string::npos) {
            throw std::invalid_argument("invalid query parameters");
        }
        std::string reason;
        const auto search = wasaStringToRcl(db_->getConf(), stemming ? "english" : "", expression, reason);
        if (!search) throw std::runtime_error(reason.empty() ? "invalid query" : reason);

        Rcl::Query query(db_.get());
        query.setCollapseDuplicates(false);
        if (!query.setQuery(search)) {
            throw std::runtime_error(query.getReason().empty() ? "query failed" : query.getReason());
        }
        const int total = query.getResCnt();
        if (total < 0) throw std::runtime_error("query count failed");
        if (operation == "xquery") return {{"ok", true}, {"xquery", search->getDescription()}};

        const int maxoccs = integer(request, "maxoccs", 2, -1);
        const int ctxwords = integer(request, "ctxwords", -1, -1);
        if (operation == "snippets") {
            const int rank = integer(request, "rank", 0, 0);
            Rcl::Doc doc;
            if (!query.getDoc(rank, doc)) throw std::out_of_range("document rank out of range");
            return {{"ok", true}, {"snippets", snippets(query, doc, maxoccs, ctxwords)}};
        }

        if (operation == "details") {
            const auto ranks = request.at("ranks").get<std::vector<int>>();
            const auto text_ranks = request.value("text_ranks", std::vector<int>{});
            if (ranks.size() > 800 || text_ranks.size() > 800) throw std::invalid_argument("too many ranks");
            auto rows = Json::array();
            for (const int rank : ranks) {
                Rcl::Doc doc;
                const bool fetch = std::find(text_ranks.begin(), text_ranks.end(), rank) != text_ranks.end();
                if (rank < 0 || !query.getDoc(rank, doc, fetch)) throw std::out_of_range("document rank out of range");
                // Full bodies are only needed for receipts at or below the reader limit.
                if (doc.text.size() > 2000000) doc.text.resize(1024000);
                rows.push_back({{"rank", rank}, {"url", doc.url}, {"ipath", doc.ipath},
                                {"mtype", doc.mimetype}, {"dbytes", doc.dbytes}, {"text", doc.text},
                                {"snippets", snippets(query, doc, maxoccs, ctxwords)}});
            }
            return {{"ok", true}, {"rows", rows}};
        }

        const int limit = integer(request, "limit", 20, 0);
        const int scan_cap = integer(request, "scan_cap", limit, 0);
        const auto fields = request.value("fields", std::vector<std::string>{"url", "ipath", "title", "mtype"});
        const bool with_snippets = request.value("with_snippets", false);
        Json result = {{"ok", true}, {"total", total}, {"docs", Json::array()}};
        if (with_snippets) result["snippets"] = Json::array();

        for (int rank = 0; rank < std::min(limit, scan_cap); ++rank) {
            Rcl::Doc doc;
            if (!query.getDoc(rank, doc)) break;
            auto projected = Json::object();
            for (const auto& field : fields) projected[field] = field_value(*db_, doc, field);
            result["docs"].push_back(std::move(projected));
            if (with_snippets) result["snippets"].push_back(snippets(query, doc, maxoccs, ctxwords));
        }
        return result;
    }

private:
    fs::path resolve_index(const Json& request, std::unique_ptr<ReadLock>& lock) {
        const auto confdir = request.at("confdir").get<std::string>();
        if (confdir.empty() || confdir.find('\0') != std::string::npos) {
            throw std::invalid_argument("invalid confdir");
        }
        auto path = fs::canonical(confdir);
        if (request.value("resolve_generation", false)) {
            lock = std::make_unique<ReadLock>(path / "ask-read.lock");
            const auto pointer = path / "ask-active";
            if (lock->held() && fs::is_symlink(pointer)) {
                const auto target = fs::weakly_canonical(pointer);
                if (target.parent_path() == path / "ask-generations" && fs::is_directory(target)) path = target;
            }
        }
        return path;
    }

    void open_index(const fs::path& path) {
        if (db_ && path == path_) return;
        if (!fs::is_directory(path)) throw std::runtime_error("index configuration directory is missing");

        const auto confdir = path.string();
        std::string reason;
        std::unique_ptr<RclConfig> config(recollinit(RCLINIT_PYTHON, nullptr, nullptr, reason, &confdir));
        if (!config || !config->ok()) throw std::runtime_error("invalid Recoll configuration");
        auto db = std::make_unique<Rcl::Db>(config.get());
        if (!db->open(Rcl::Db::DbRO)) throw std::runtime_error("cannot open Recoll index");
        path_ = path;
        db_ = std::move(db);
        config_ = std::move(config);
    }

    Json term_match(const Json& request) {
        const auto pattern = request.at("pattern").get<std::string>();
        const int maximum = integer(request, "maxlen", 32, -1);
        Rcl::TermMatchResult matches(true);
        if (pattern.find('\0') != std::string::npos ||
            !db_->termMatch(Rcl::Db::ET_WILD, "english", pattern, matches, maximum)) {
            throw std::runtime_error("wildcard term match failed");
        }
        auto terms = Json::array();
        for (const auto& entry : matches.entries) terms.push_back(entry.term);
        return {{"ok", true}, {"terms", std::move(terms)}};
    }

    fs::path path_;
    std::unique_ptr<RclConfig> config_;
    std::unique_ptr<Rcl::Db> db_;
    std::unique_ptr<ReadLock> reader_;
    std::optional<fs::path> leased_;
    bool immutable_ = false;
};

} // namespace

int main() {
    // Recoll can log directly to a file descriptor. Keep the protocol on its own
    // stream and discard all native output, including during index transitions.
    const int protocol_fd = fcntl(STDOUT_FILENO, F_DUPFD_CLOEXEC, 3);
    const int quiet = open("/dev/null", O_WRONLY | O_CLOEXEC);
    if (protocol_fd == -1 || quiet == -1 || dup2(quiet, STDOUT_FILENO) == -1 ||
        dup2(quiet, STDERR_FILENO) == -1) return 1;
    close(quiet);
    const auto close_file = [](FILE* stream) { fclose(stream); };
    std::unique_ptr<FILE, decltype(close_file)> output(fdopen(protocol_fd, "w"), close_file);
    if (!output) return 1;

    Worker worker;
    std::string line;
    while (std::getline(std::cin, line)) {
        Json response;
        try {
            response = worker.dispatch(Json::parse(line));
        } catch (const Xapian::Error& error) {
            response = {{"ok", false}, {"error", error.get_msg()}};
        } catch (const std::system_error& error) {
            response = {{"ok", false}, {"error", error.what()}};
            if (error.code() == std::errc::permission_denied) response["code"] = "PERMISSION_DENIED";
        } catch (const std::exception& error) {
            response = {{"ok", false}, {"error", error.what()}};
        }
        const auto json = response.dump(-1, ' ', false, Json::error_handler_t::replace);
        if (std::fprintf(output.get(), "%s\n", json.c_str()) < 0 || std::fflush(output.get()) == EOF) return 1;
    }
    return std::cin.bad() ? 1 : 0;
}
