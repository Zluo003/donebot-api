package donebotmcpmarket

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func decodeLearnDevToolJSON(t *testing.T, resp map[string]any) map[string]any {
	t.Helper()
	require.Nil(t, resp["error"], "unexpected jsonrpc error: %v", resp["error"])
	resMap, ok := resp["result"].(map[string]any)
	require.True(t, ok, "result must be object")
	require.False(t, resMap["isError"].(bool), "unexpected tool error: %v", resMap["content"])
	content := resMap["content"].([]any)
	require.NotEmpty(t, content)
	text := content[0].(map[string]any)["text"].(string)
	var out map[string]any
	require.NoError(t, json.Unmarshal([]byte(text), &out), "tool output must be valid JSON: %s", text)
	return out
}

func TestLearnDevSeedSpecsValidAndMatchRuntimeTools(t *testing.T) {
	specs := learnDevSeedSpecs()
	require.Len(t, specs, 4)

	expected := []struct {
		slug           string
		category       string
		sortOrder      int
		thresholdLabel string
		bundleFile     string
		fieldCount     int
		toolCount      int
	}{
		{"anki-connect", "learning", 400, "免 Key · 连本地 Anki", "anki-connect-mcp.mjs", 2, 5},
		{"academic-papers", "learning", 410, "免 Key · 即开即用", "academic-papers-mcp.mjs", 0, 4},
		{"echarts-chart", "office", 420, "免 Key · 即开即用", "echarts-chart-mcp.mjs", 0, 3},
		{"github-hub", "devops", 430, "免 Key 查热榜 · 可选填 PAT", "github-hub-mcp.mjs", 3, 5},
	}

	db := openTestSQLiteDB(t)
	svc := New(db, true)
	ctx := context.Background()
	require.NoError(t, svc.EnsureSeedData(ctx))

	cats, err := svc.ListCategories(ctx, false)
	require.NoError(t, err)
	catBySlug := make(map[string]int64, len(cats))
	for _, c := range cats {
		catBySlug[c.Slug] = c.ID
	}

	seenSlugs := map[string]struct{}{}
	for i, spec := range specs {
		exp := expected[i]
		require.Equal(t, exp.slug, spec.Slug)
		require.Equal(t, exp.category, spec.CategorySlug)
		require.Equal(t, exp.sortOrder, spec.SortOrder)
		require.Equal(t, exp.thresholdLabel, spec.ThresholdLabel)
		require.Equal(t, exp.bundleFile, spec.BundleFile)
		require.Equal(t, ThresholdL1Free, spec.ThresholdLevel)
		require.Equal(t, SourceDoneBot, spec.SourceType)
		require.Equal(t, RuntimeManagedBundle, spec.RuntimeType)
		require.Equal(t, StatusPublished, spec.Status)
		require.True(t, validUUID(spec.ID))
		require.True(t, validSlug(spec.Slug))
		require.True(t, validVersion(spec.Version))
		require.NotEmpty(t, spec.SetupSteps)
		require.Len(t, spec.Modes, 1)
		require.Len(t, spec.Modes[0].Fields, exp.fieldCount)
		require.Len(t, spec.Tools, exp.toolCount)

		_, dup := seenSlugs[spec.Slug]
		require.False(t, dup, "duplicate slug %s", spec.Slug)
		seenSlugs[spec.Slug] = struct{}{}

		bundleCode, err := readEmbeddedBundle(spec.BundleFile)
		require.NoError(t, err)
		require.NotEmpty(t, bundleCode)
		sha, size := ComputeBundleMeta(bundleCode)
		require.NotEmpty(t, sha)
		require.Greater(t, size, int64(0))
		require.LessOrEqual(t, size, int64(MaxBundleBytes))

		catID, ok := catBySlug[spec.CategorySlug]
		require.True(t, ok, "unknown category slug %s", spec.CategorySlug)

		_, err = svc.validateSaveItemInput(ctx, SaveItemInput{
			Slug:                spec.Slug,
			CategoryID:          catID,
			Name:                spec.Name,
			Tagline:             spec.Tagline,
			Description:         spec.Description,
			IconKey:             spec.IconKey,
			SourceType:          spec.SourceType,
			ThresholdLevel:      spec.ThresholdLevel,
			ThresholdLabel:      spec.ThresholdLabel,
			RuntimeType:         spec.RuntimeType,
			Version:             spec.Version,
			MinClientVersion:    spec.MinClientVersion,
			SupportsMulti:       spec.SupportsMulti,
			RequiresIPWhitelist: spec.RequiresIPWhitelist,
			IPWhitelistHint:     spec.IPWhitelistHint,
			ConsoleURL:          spec.ConsoleURL,
			DocsURL:             spec.DocsURL,
			SetupSteps:          spec.SetupSteps,
			Modes:               spec.Modes,
			Tools:               spec.Tools,
			Tags:                spec.Tags,
			RecommendedBotSlugs: spec.RecommendedBotSlugs,
			BundleCode:          &bundleCode,
			SortOrder:           spec.SortOrder,
			Status:              spec.Status,
		}, "")
		require.NoError(t, err, "validateSaveItemInput failed for %s", spec.Slug)

		seeded, err := svc.GetAdminItem(ctx, spec.Slug)
		require.NoError(t, err, "GetAdminItem failed for seeded %s", spec.Slug)
		require.Equal(t, spec.ID, seeded.ID)
		require.Equal(t, StatusPublished, seeded.Status)
		require.True(t, seeded.HasBundle)
		require.Equal(t, sha, seeded.BundleSHA256)

		// Verify live Node process tools/list matches spec.Tools 1-to-1
		client := startMCPBundleProcess(t, spec.BundleFile, nil)
		initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
		require.Nil(t, initResp["error"])
		client.notify(t, "notifications/initialized", nil)
		listResp := client.call(t, "tools/list", nil)
		require.Nil(t, listResp["error"])
		runtimeTools := listResp["result"].(map[string]any)["tools"].([]any)
		require.Len(t, runtimeTools, len(spec.Tools), "tool count mismatch for %s", spec.Slug)

		specToolNames := make([]string, 0, len(spec.Tools))
		for _, st := range spec.Tools {
			specToolNames = append(specToolNames, st.Name)
		}
		runtimeToolNames := make([]string, 0, len(runtimeTools))
		for _, rt := range runtimeTools {
			runtimeToolNames = append(runtimeToolNames, rt.(map[string]any)["name"].(string))
		}
		require.Equal(t, specToolNames, runtimeToolNames, "tool list mismatch for %s", spec.Slug)
	}
}

func TestAnkiConnectManagedBundleLiveMock(t *testing.T) {
	const testApiKey = "anki_secret_key_998877"
	var createDeckCalls atomic.Int32
	var rejectAuth atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, http.MethodPost, r.Method)
		w.Header().Set("Content-Type", "application/json")

		var req struct {
			Action  string         `json:"action"`
			Version int            `json:"version"`
			Key     string         `json:"key"`
			Params  map[string]any `json:"params"`
		}
		require.NoError(t, json.NewDecoder(r.Body).Decode(&req))
		require.Equal(t, 6, req.Version, "AnkiConnect request must use version 6")

		if rejectAuth.Load() {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": nil,
				"error":  "valid api key must be provided; got " + req.Key,
			})
			return
		}
		require.Equal(t, testApiKey, req.Key)

		switch req.Action {
		case "version":
			_ = json.NewEncoder(w).Encode(map[string]any{"result": 6, "error": nil})
		case "deckNamesAndIds":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]int64{"Default": 1, "英语::考研核心词": 170001},
				"error":  nil,
			})
		case "getDeckStats":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"1":      map[string]any{"deck_id": 1, "name": "Default", "new_count": 5, "learn_count": 2, "review_count": 10, "total_in_deck": 120},
					"170001": map[string]any{"deck_id": 170001, "name": "英语::考研核心词", "new_count": 20, "learn_count": 4, "review_count": 35, "total_in_deck": 500},
				},
				"error": nil,
			})
		case "modelNamesAndIds":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]int64{"Basic": 101, "Cloze": 102},
				"error":  nil,
			})
		case "modelFieldNames":
			modelName := req.Params["modelName"].(string)
			fields := []string{"Front", "Back"}
			if modelName == "Cloze" {
				fields = []string{"Text", "Back Extra"}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"result": fields, "error": nil})
		case "findNotes":
			require.Equal(t, "deck:英语::考研核心词", req.Params["query"])
			_ = json.NewEncoder(w).Encode(map[string]any{"result": []int64{9001, 9002}, "error": nil})
		case "notesInfo":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": []map[string]any{
					{
						"noteId":    9001,
						"modelName": "Basic",
						"tags":      []string{"高频"},
						"cards":     []int64{8001},
						"fields": map[string]any{
							"Front": map[string]any{"value": "ubiquitous", "order": 0},
							"Back":  map[string]any{"value": "无处不在的", "order": 1},
						},
					},
				},
				"error": nil,
			})
		case "createDeck":
			createDeckCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"result": 170002, "error": nil})
		case "addNote":
			note := req.Params["note"].(map[string]any)
			require.Equal(t, "计算机::操作系统", note["deckName"])
			_ = json.NewEncoder(w).Encode(map[string]any{"result": 1700999001, "error": nil})
		case "canAddNotesWithErrorDetail":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": []map[string]any{
					{"canAdd": true},
					{"canAdd": false, "error": "cannot create note because it is a duplicate"},
					{"canAdd": true},
				},
				"error": nil,
			})
		case "addNotes":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": []any{1700999010, nil, 1700999012},
				"error":  nil,
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"result": nil, "error": "unsupported action: " + req.Action})
		}
	}))
	defer srv.Close()

	// 1. Verify init succeeds when AnkiConnect responds with v6
	okInitClient := startMCPBundleProcess(t, "anki-connect-mcp.mjs", []string{
		"ANKI_CONNECT_URL=" + srv.URL,
		"ANKI_API_KEY=" + testApiKey,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	initResp := okInitClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	okInitClient.notify(t, "notifications/initialized", nil)

	// 2. Verify init failure against unreachable port gives clear Chinese 2055492159 hint
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	closedAddr := ln.Addr().String()
	require.NoError(t, ln.Close())

	deadClient := startMCPBundleProcess(t, "anki-connect-mcp.mjs", []string{
		"ANKI_CONNECT_URL=http://" + closedAddr,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	deadResp := deadClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, deadResp["error"])
	deadMsg := deadResp["error"].(map[string]any)["message"].(string)
	require.Contains(t, deadMsg, "2055492159")
	require.Contains(t, deadMsg, "Anki")

	// 3. Verify init API key error redacts secret
	rejectAuth.Store(true)
	badAuthClient := startMCPBundleProcess(t, "anki-connect-mcp.mjs", []string{
		"ANKI_CONNECT_URL=" + srv.URL,
		"ANKI_API_KEY=" + testApiKey,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badAuthResp := badAuthClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badAuthResp["error"])
	badAuthMsg := badAuthResp["error"].(map[string]any)["message"].(string)
	require.NotContains(t, badAuthMsg, testApiKey)
	require.Contains(t, badAuthMsg, "[REDACTED]")
	rejectAuth.Store(false)

	// 4. Test all 5 Anki tools
	decksData := decodeLearnDevToolJSON(t, okInitClient.call(t, "tools/call", map[string]any{
		"name":      "anki_list_decks",
		"arguments": map[string]any{"include_stats": true},
	}))
	require.Equal(t, float64(2), decksData["total"])
	decks := decksData["decks"].([]any)
	require.Len(t, decks, 2)

	modelsData := decodeLearnDevToolJSON(t, okInitClient.call(t, "tools/call", map[string]any{
		"name":      "anki_list_models",
		"arguments": map[string]any{"include_fields": true},
	}))
	require.Equal(t, float64(2), modelsData["total"])

	findData := decodeLearnDevToolJSON(t, okInitClient.call(t, "tools/call", map[string]any{
		"name":      "anki_find_notes",
		"arguments": map[string]any{"query": "deck:英语::考研核心词", "limit": 10},
	}))
	require.Equal(t, float64(2), findData["total_matched"])
	foundNotes := findData["notes"].([]any)
	require.Len(t, foundNotes, 1)
	require.Equal(t, "ubiquitous", foundNotes[0].(map[string]any)["fields"].(map[string]any)["Front"])

	addData := decodeLearnDevToolJSON(t, okInitClient.call(t, "tools/call", map[string]any{
		"name": "anki_add_note",
		"arguments": map[string]any{
			"deck_name": "计算机::操作系统",
			"front":     "什么是死锁的四个必要条件？",
			"back":      "互斥、占有且等待、不可剥夺、循环等待",
			"tags":      []string{"OS", "面试高频"},
		},
	}))
	require.Equal(t, true, addData["created"])
	require.Equal(t, float64(1700999001), addData["note_id"])

	batchData := decodeLearnDevToolJSON(t, okInitClient.call(t, "tools/call", map[string]any{
		"name": "anki_add_notes_batch",
		"arguments": map[string]any{
			"deck_name":    "计算机::网络",
			"default_tags": []string{"TCP"},
			"notes": []map[string]any{
				{"front": "TCP 三次握手作用？", "back": "确认双方收发能力与初始序列号"},
				{"front": "重复卡片", "back": "已存在"},
				{"front": "HTTPS 默认端口？", "back": "443"},
			},
		},
	}))
	require.Equal(t, float64(3), batchData["total"])
	require.Equal(t, float64(2), batchData["added_count"])
	require.Equal(t, float64(1), batchData["duplicate_or_failed_count"])
	batchResults := batchData["results"].([]any)
	require.Equal(t, "added", batchResults[0].(map[string]any)["status"])
	require.Equal(t, "duplicate", batchResults[1].(map[string]any)["status"])
	require.Equal(t, "added", batchResults[2].(map[string]any)["status"])
	require.GreaterOrEqual(t, createDeckCalls.Load(), int32(2))
}

func TestAcademicPapersManagedBundleLiveMock(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/query":
			w.Header().Set("Content-Type", "application/atom+xml; charset=utf-8")
			require.Contains(t, r.URL.Query().Get("search_query"), "transformer")
			_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <opensearch:totalResults>42</opensearch:totalResults>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:00:00Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
      You Need &amp; Beyond</title>
    <summary>The dominant sequence transduction models are based on complex recurrent neural networks.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <arxiv:primary_category term="cs.CL"/>
    <category term="cs.CL"/>
    <category term="cs.LG"/>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
  </entry>
</feed>`))

		case r.URL.Path == "/graph/v1/paper/search":
			w.Header().Set("Content-Type", "application/json")
			require.Equal(t, "large language model", r.URL.Query().Get("query"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"total": 120,
				"data": []map[string]any{
					{
						"paperId":                  "s2_001",
						"title":                    "Language Models are Few-Shot Learners",
						"authors":                  []map[string]string{{"name": "Tom Brown"}, {"name": "Benjamin Mann"}},
						"year":                     2020,
						"venue":                    "NeurIPS",
						"citationCount":            45000,
						"influentialCitationCount": 4200,
						"externalIds":              map[string]string{"DOI": "10.48550/arXiv.2005.14165", "ArXiv": "2005.14165"},
						"url":                      "https://www.semanticscholar.org/paper/s2_001",
						"openAccessPdf":            map[string]string{"url": "https://arxiv.org/pdf/2005.14165.pdf"},
						"abstract":                 "Scaling up language models greatly improves task-agnostic few-shot performance.",
					},
				},
			})

		case r.URL.Path == "/entrez/eutils/esearch.fcgi":
			w.Header().Set("Content-Type", "application/json")
			require.Equal(t, "pubmed", r.URL.Query().Get("db"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"esearchresult": map[string]any{
					"count":  "88",
					"idlist": []string{"38123456"},
				},
			})

		case r.URL.Path == "/entrez/eutils/esummary.fcgi":
			w.Header().Set("Content-Type", "application/json")
			require.Equal(t, "38123456", r.URL.Query().Get("id"))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"uids": []string{"38123456"},
					"38123456": map[string]any{
						"uid":             "38123456",
						"title":           "CRISPR-Cas9 therapeutic gene editing in clinical trials.",
						"authors":         []map[string]string{{"name": "Doudna JA"}, {"name": "Charpentier E"}},
						"fulljournalname": "Nature Medicine",
						"pubdate":         "2024 Mar",
						"volume":          "30",
						"issue":           "3",
						"pages":           "101-112",
						"articleids": []map[string]string{
							{"idtype": "doi", "value": "10.1038/s41591-024-00001-x"},
							{"idtype": "pmc", "value": "PMC10999999"},
						},
					},
				},
			})

		case strings.HasPrefix(r.URL.Path, "/works/"):
			w.Header().Set("Content-Type", "application/json")
			rawDoi := strings.TrimPrefix(r.URL.Path, "/works/")
			if rawDoi == "10.1038/nature14539" || r.URL.RawPath == "/works/10.1038%2Fnature14539" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status": "ok",
					"message": map[string]any{
						"DOI":                    "10.1038/nature14539",
						"type":                   "journal-article",
						"title":                  []string{"Deep learning"},
						"container-title":        []string{"Nature"},
						"publisher":              "Springer Science and Business Media LLC",
						"volume":                 "521",
						"issue":                  "7553",
						"page":                   "436-444",
						"is-referenced-by-count": 78000,
						"URL":                    "https://doi.org/10.1038/nature14539",
						"published-print":        map[string]any{"date-parts": [][]int{{2015, 5, 28}}},
						"author": []map[string]string{
							{"given": "Yann", "family": "LeCun"},
							{"given": "Yoshua", "family": "Bengio"},
							{"given": "Geoffrey", "family": "Hinton"},
						},
					},
				})
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte("Resource not found."))

		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte("not found: " + r.URL.Path))
		}
	}))
	defer srv.Close()

	client := startMCPBundleProcess(t, "academic-papers-mcp.mjs", []string{
		"ACADEMIC_ARXIV_BASE_URL=" + srv.URL,
		"ACADEMIC_S2_BASE_URL=" + srv.URL,
		"ACADEMIC_CROSSREF_BASE_URL=" + srv.URL,
		"ACADEMIC_PUBMED_BASE_URL=" + srv.URL,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})

	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)

	// 1. arXiv Atom XML parsing
	arxivData := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "paper_search_arxiv",
		"arguments": map[string]any{"query": "transformer", "category": "cs.CL", "max_results": 5},
	}))
	require.Equal(t, float64(42), arxivData["total_results"])
	arxivPapers := arxivData["papers"].([]any)
	require.Len(t, arxivPapers, 1)
	p0 := arxivPapers[0].(map[string]any)
	require.Equal(t, "1706.03762v7", p0["arxiv_id"])
	require.Equal(t, "Attention Is All You Need & Beyond", p0["title"])
	require.Equal(t, "http://arxiv.org/pdf/1706.03762v7", p0["pdf_url"])
	require.Equal(t, "cs.CL", p0["primary_category"])

	// 2. Semantic Scholar
	s2Data := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "paper_search_semantic_scholar",
		"arguments": map[string]any{"query": "large language model", "min_citation_count": 1000},
	}))
	require.Equal(t, float64(120), s2Data["total"])
	s2p0 := s2Data["papers"].([]any)[0].(map[string]any)
	require.Equal(t, float64(45000), s2p0["citation_count"])
	require.Equal(t, "NeurIPS", s2p0["venue"])

	// 3. PubMed esearch + esummary
	pmData := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "paper_search_pubmed",
		"arguments": map[string]any{"query": "CRISPR", "max_results": 5},
	}))
	require.Equal(t, float64(88), pmData["total_results"])
	pmp0 := pmData["papers"].([]any)[0].(map[string]any)
	require.Equal(t, "38123456", pmp0["pmid"])
	require.Equal(t, "Nature Medicine", pmp0["journal"])
	require.Equal(t, "10.1038/s41591-024-00001-x", pmp0["doi"])

	// 4. CrossRef DOI verification (real DOI with URL prefix + fake DOI 404)
	doiOK := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "paper_verify_doi",
		"arguments": map[string]any{"doi": "https://doi.org/10.1038/nature14539"},
	}))
	require.Equal(t, true, doiOK["verified"])
	meta := doiOK["metadata"].(map[string]any)
	require.Equal(t, "Deep learning", meta["title"])
	require.Equal(t, "Nature", meta["container_title"])
	cites := doiOK["citations"].(map[string]any)
	require.Contains(t, cites["apa"].(string), "LeCun")
	require.Contains(t, cites["gbt7714"].(string), "DOI:10.1038/nature14539")
	require.Contains(t, cites["bibtex"].(string), "@article{lecun2015")

	doiFake := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "paper_verify_doi",
		"arguments": map[string]any{"doi": "10.9999/fake-paper-2026"},
	}))
	require.Equal(t, false, doiFake["verified"])
}

func TestEChartsChartManagedBundleOffline(t *testing.T) {
	allowedDir := t.TempDir()
	client := startMCPBundleProcess(t, "echarts-chart-mcp.mjs", []string{
		"ECHARTS_EXPORT_ALLOWED_DIR=" + allowedDir,
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})

	initResp := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, initResp["error"])
	client.notify(t, "notifications/initialized", nil)

	// 1. chart_generate_option across multiple chart types and light/dark themes
	barOpt := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name": "chart_generate_option",
		"arguments": map[string]any{
			"chart_type": "bar",
			"title":      "季度营收对比",
			"theme":      "dark",
			"unit":       "万元",
			"categories": []string{"Q1", "Q2", "Q3", "Q4"},
			"series": []map[string]any{
				{"name": "2025", "data": []float64{120, 150, 180, 210}},
				{"name": "2026", "data": []float64{160, 200, 240, 290}},
			},
		},
	}))
	require.Equal(t, "dark", barOpt["theme"])
	optObj := barOpt["option"].(map[string]any)
	require.Equal(t, "#0f172a", optObj["backgroundColor"])
	require.Len(t, optObj["series"].([]any), 2)

	for _, tc := range []map[string]any{
		{"chart_type": "line", "categories": []string{"周一", "周二", "周三"}, "series": []map[string]any{{"name": "活跃", "data": []int{10, 25, 18}}}},
		{"chart_type": "pie", "donut": true, "data": []map[string]any{{"name": "国内", "value": 65}, {"name": "海外", "value": 35}}},
		{"chart_type": "scatter", "data": [][]float64{{10, 20}, {15, 30}, {22, 42}}},
		{"chart_type": "radar", "indicators": []map[string]any{{"name": "速度", "max": 100}, {"name": "质量", "max": 100}, {"name": "成本", "max": 100}}, "series": []map[string]any{{"name": "方案A", "data": []int{85, 92, 78}}}},
		{"chart_type": "funnel", "data": []map[string]any{{"name": "曝光", "value": 1000}, {"name": "点击", "value": 320}, {"name": "成交", "value": 80}}},
		{"chart_type": "heatmap", "categories": []string{"早", "中", "晚"}, "y_categories": []string{"周一", "周二"}, "data": [][]int{{0, 0, 5}, {1, 0, 9}, {2, 1, 12}}},
	} {
		res := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
			"name":      "chart_generate_option",
			"arguments": tc,
		}))
		require.Equal(t, tc["chart_type"], res["chart_type"])
		require.NotNil(t, res["option"])
	}

	// 2. chart_render_svg for bar, line, pie with Chinese titles
	for _, ct := range []string{"bar", "line", "pie"} {
		args := map[string]any{
			"chart_type": ct,
			"title":      "中文数据图表-" + ct,
			"theme":      "light",
			"categories": []string{"一月", "二月", "三月"},
			"series":     []map[string]any{{"name": "销售额", "data": []int{120, 185, 240}}},
		}
		if ct == "pie" {
			args = map[string]any{
				"chart_type": "pie",
				"title":      "中文占比分布",
				"data":       []map[string]any{{"name": "华东", "value": 52}, {"name": "华南", "value": 28}, {"name": "华北", "value": 20}},
			}
		}
		svgRes := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
			"name":      "chart_render_svg",
			"arguments": args,
		}))
		svg := svgRes["svg"].(string)
		require.True(t, strings.HasPrefix(svg, "<svg "))
		require.True(t, strings.HasSuffix(svg, "</svg>"))
		require.Contains(t, svg, "中文")
		require.True(t, strings.HasPrefix(svgRes["data_uri"].(string), "data:image/svg+xml"))
	}

	// 3. chart_export_html inline string + safe file export
	htmlOutPath := filepath.Join(allowedDir, "reports", "q1-dashboard.html")
	htmlRes := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name": "chart_export_html",
		"arguments": map[string]any{
			"chart_type":  "bar",
			"title":       "季度经营看板 </script><script>alert(1)</script>",
			"theme":       "light",
			"categories":  []string{"1月", "2月", "3月"},
			"series":      []map[string]any{{"name": "收入", "data": []int{80, 110, 145}}},
			"output_path": htmlOutPath,
		},
	}))
	htmlText := htmlRes["html"].(string)
	require.Contains(t, htmlText, "<!DOCTYPE html>")
	require.Contains(t, htmlText, "echarts")
	require.NotContains(t, htmlText, "<script>alert(1)</script>", "HTML/script injection must be escaped")
	require.NotEmpty(t, htmlRes["written_to"])

	diskBytes, err := os.ReadFile(htmlOutPath)
	require.NoError(t, err)
	require.Equal(t, htmlText, string(diskBytes))

	// 4. Security guard: reject sensitive paths & disallowed extensions
	for _, badPath := range []string{
		"/etc/evil.html",
		filepath.Join(allowedDir, "..", "escape.html"),
		filepath.Join(allowedDir, ".ssh", "keys.html"),
		filepath.Join(allowedDir, "report.txt"),
	} {
		errResp := client.call(t, "tools/call", map[string]any{
			"name": "chart_export_html",
			"arguments": map[string]any{
				"chart_type":  "bar",
				"categories":  []string{"A"},
				"series":      []map[string]any{{"name": "S", "data": []int{1}}},
				"output_path": badPath,
			},
		})
		resMap := errResp["result"].(map[string]any)
		require.True(t, resMap["isError"].(bool), "expected security rejection for path %s", badPath)
	}
}

func TestGitHubHubManagedBundleLiveMock(t *testing.T) {
	const (
		validToken   = "ghp_valid_token_abc1234567890"
		invalidToken = "ghp_invalid_secret_xyz987654321"
	)

	readmeMarkdown := "# DoneBot Demo\n\n一款高效的中文 AI 研发助手。"
	readmeB64 := base64.StdEncoding.EncodeToString([]byte(readmeMarkdown))

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && (r.URL.Path == "/trending" || r.URL.Path == "/trending/go"):
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			require.Equal(t, "weekly", r.URL.Query().Get("since"))
			_, _ = w.Write([]byte(`<html><body>
<article class="Box-row">
  <h2 class="h3 lh-condensed"><a href="/donebot/awesome-mcp"> donebot / awesome-mcp </a></h2>
  <p class="col-9 color-fg-muted my-1 pr-4">Curated MCP servers &amp; tooling for AI agents</p>
  <div class="f6 color-fg-muted mt-2">
    <span itemprop="programmingLanguage">Go</span>
    <a href="/donebot/awesome-mcp/stargazers">12,345</a>
    <a href="/donebot/awesome-mcp/forks">1,230</a>
    <span>Built by <img alt="@alice" /><img alt="@bob" /></span>
    <span class="d-inline-block float-sm-right">2,456 stars this week</span>
  </div>
</article>
</body></html>`))

		case r.Method == http.MethodGet && r.URL.Path == "/user":
			w.Header().Set("Content-Type", "application/json")
			auth := r.Header.Get("Authorization")
			if auth == "Bearer "+validToken {
				_ = json.NewEncoder(w).Encode(map[string]any{"login": "octocat", "id": 1})
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"message": fmt.Sprintf("Bad credentials for %s and token %s", auth, invalidToken),
			})

		case r.Method == http.MethodGet && r.URL.Path == "/search/repositories":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"total_count":        1,
				"incomplete_results": false,
				"items": []map[string]any{
					{
						"full_name":        "donebot/awesome-mcp",
						"description":      "Curated MCP servers",
						"html_url":         "https://github.com/donebot/awesome-mcp",
						"language":         "Go",
						"stargazers_count": 12345,
						"forks_count":      1230,
						"topics":           []string{"mcp", "ai"},
						"license":          map[string]string{"spdx_id": "MIT"},
					},
				},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/repos/donebot/awesome-mcp":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"full_name":        "donebot/awesome-mcp",
				"description":      "Curated MCP servers",
				"html_url":         "https://github.com/donebot/awesome-mcp",
				"language":         "Go",
				"stargazers_count": 12345,
				"forks_count":      1230,
				"default_branch":   "main",
				"license":          map[string]string{"spdx_id": "MIT"},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/repos/donebot/awesome-mcp/readme":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"name":     "README.md",
				"path":     "README.md",
				"encoding": "base64",
				"content":  readmeB64,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/repos/donebot/awesome-mcp/issues":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]map[string]any{
				{
					"number":   101,
					"title":    "Support streaming responses",
					"state":    "open",
					"user":     map[string]string{"login": "alice"},
					"labels":   []map[string]string{{"name": "enhancement"}},
					"comments": 3,
					"html_url": "https://github.com/donebot/awesome-mcp/issues/101",
					"body":     "Feature request details",
				},
				{
					"number":       102,
					"title":        "Fix typo in README",
					"state":        "open",
					"user":         map[string]string{"login": "bob"},
					"pull_request": map[string]string{"url": "https://api.github.com/repos/donebot/awesome-mcp/pulls/102"},
					"html_url":     "https://github.com/donebot/awesome-mcp/pull/102",
				},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/repos/donebot/awesome-mcp/issues":
			w.Header().Set("Content-Type", "application/json")
			require.Equal(t, "Bearer "+validToken, r.Header.Get("Authorization"))
			var payload map[string]any
			require.NoError(t, json.NewDecoder(r.Body).Decode(&payload))
			require.Equal(t, "新增中文文档", payload["title"])
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"number":     103,
				"title":      payload["title"],
				"state":      "open",
				"html_url":   "https://github.com/donebot/awesome-mcp/issues/103",
				"labels":     []map[string]string{{"name": "docs"}},
				"created_at": "2026-11-30T00:00:00Z",
			})

		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"message": "not found: " + r.URL.Path})
		}
	}))
	defer srv.Close()

	// 1. No token + DONEBOT_MCP_VERIFY_ON_INIT=1 -> passes immediately (zero-key mode)
	noTokenClient := startMCPBundleProcess(t, "github-hub-mcp.mjs", []string{
		"GITHUB_TOKEN=",
		"GITHUB_API_BASE_URL=" + srv.URL,
		"GITHUB_TRENDING_URL=" + srv.URL + "/trending",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	noTokInit := noTokenClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, noTokInit["error"])
	noTokenClient.notify(t, "notifications/initialized", nil)

	// Without token, github_create_issue must fail clearly
	noTokCreate := noTokenClient.call(t, "tools/call", map[string]any{
		"name":      "github_create_issue",
		"arguments": map[string]any{"repo": "donebot/awesome-mcp", "title": "test"},
	})
	require.True(t, noTokCreate["result"].(map[string]any)["isError"].(bool))
	require.Contains(t, noTokCreate["result"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string), "GITHUB_TOKEN")

	// 2. Invalid token + DONEBOT_MCP_VERIFY_ON_INIT=1 -> 401 failure AND token strictly redacted
	badTokenClient := startMCPBundleProcess(t, "github-hub-mcp.mjs", []string{
		"GITHUB_TOKEN=" + invalidToken,
		"GITHUB_API_BASE_URL=" + srv.URL,
		"GITHUB_TRENDING_URL=" + srv.URL + "/trending",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	badTokInit := badTokenClient.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.NotNil(t, badTokInit["error"])
	badMsg := badTokInit["error"].(map[string]any)["message"].(string)
	require.Contains(t, badMsg, "401")
	require.NotContains(t, badMsg, invalidToken)
	require.Contains(t, badMsg, "[REDACTED]")

	// 3. Valid token + all 5 tools
	client := startMCPBundleProcess(t, "github-hub-mcp.mjs", []string{
		"GITHUB_TOKEN=" + validToken,
		"GITHUB_API_BASE_URL=" + srv.URL,
		"GITHUB_TRENDING_URL=" + srv.URL + "/trending",
		"DONEBOT_MCP_VERIFY_ON_INIT=1",
	})
	okInit := client.call(t, "initialize", map[string]any{"protocolVersion": "2024-11-05"})
	require.Nil(t, okInit["error"])
	client.notify(t, "notifications/initialized", nil)

	trendData := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "github_trending",
		"arguments": map[string]any{"language": "go", "since": "weekly", "limit": 5},
	}))
	require.Equal(t, float64(1), trendData["total"])
	t0 := trendData["repositories"].([]any)[0].(map[string]any)
	require.Equal(t, "donebot/awesome-mcp", t0["full_name"])
	require.Equal(t, "Curated MCP servers & tooling for AI agents", t0["description"])
	require.Equal(t, "Go", t0["language"])
	require.Equal(t, float64(12345), t0["stars"])
	require.Equal(t, float64(1230), t0["forks"])
	require.Equal(t, float64(2456), t0["stars_in_period"])
	require.Equal(t, []any{"alice", "bob"}, t0["built_by"])

	searchData := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "github_search_repos",
		"arguments": map[string]any{"query": "mcp", "sort": "stars"},
	}))
	require.Equal(t, float64(1), searchData["total_count"])

	readmeData := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "github_get_repo_readme",
		"arguments": map[string]any{"repo": "donebot/awesome-mcp"},
	}))
	require.Equal(t, true, readmeData["readme_found"])
	require.Equal(t, readmeMarkdown, readmeData["readme"])

	issuesOnly := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name":      "github_list_issues",
		"arguments": map[string]any{"repo": "donebot/awesome-mcp", "type": "issue"},
	}))
	require.Equal(t, float64(1), issuesOnly["returned"])
	require.Equal(t, float64(101), issuesOnly["items"].([]any)[0].(map[string]any)["number"])

	createdIssue := decodeLearnDevToolJSON(t, client.call(t, "tools/call", map[string]any{
		"name": "github_create_issue",
		"arguments": map[string]any{
			"repo":   "donebot/awesome-mcp",
			"title":  "新增中文文档",
			"body":   "补充中文快速上手指南",
			"labels": []string{"docs"},
		},
	}))
	require.Equal(t, true, createdIssue["created"])
	require.Equal(t, float64(103), createdIssue["number"])
}
