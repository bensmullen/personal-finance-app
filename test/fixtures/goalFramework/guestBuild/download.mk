# Minimal producer from Buildroot 2f9129e7 (Makefile and package/pkg-download.mk).
# Include a configured value and recurse so only the BR2_WGET override works.
.DEFAULT_GOAL := source
-include $(BUILD_DIR)/.config
BR2_WGET ?= "unbounded-default-must-not-run"
qstrip = $(strip $(subst ",,$(1)))
PKG = SAMPLE
SAMPLE_DL_DIR = $(BUILD_DIR)/dl
SAMPLE_HASH_FILES = $(HASH_FILE)
SAMPLE_DL_VERSION = 1
SAMPLE_DL_SUBDIR = sample
SAMPLE_VERSION = 1
SAMPLE_RAWNAME = sample
DL_DIR = $(BUILD_DIR)/legacy
DL_WRAPPER = support/download/dl-wrapper
DOWNLOAD_URIS = $(SOURCE_SITE)
BR2_DOWNLOAD_FORCE_CHECK_HASHES = y
BR_NO_CHECK_HASH_FOR =
export BUILD_DIR
# Buildroot clears overrides in the recursive child before computing QUIET.
ifneq ($(MAKELEVEL),0)
MAKEOVERRIDES :=
QUIET := $(if $(findstring s,$(filter-out --%,$(MAKEFLAGS))),-q)
endif

define DOWNLOAD
	mkdir -p $($(PKG)_DL_DIR)
	WGET="$(call qstrip,$(BR2_WGET))" \
	BR2_DOWNLOAD_FORCE_CHECK_HASHES="$(BR2_DOWNLOAD_FORCE_CHECK_HASHES)" \
	BR_NO_CHECK_HASH_FOR="$(if $(BR2_DOWNLOAD_FORCE_CHECK_HASHES),,$(BR_NO_CHECK_HASH_FOR))" \
		flock $($(PKG)_DL_DIR)/.lock $(DL_WRAPPER) \
		-c '$($(PKG)_DL_VERSION)' \
		-d '$($(PKG)_DL_DIR)' \
		-D '$(DL_DIR)' \
		-f '$(notdir $(1))' \
		$(foreach f,$($(PKG)_HASH_FILES),-H '$(f)') \
		-n '$($(PKG)_DL_SUBDIR)-$($(PKG)_VERSION)' \
		-N '$($(PKG)_RAWNAME)' \
		-o '$($(PKG)_DL_DIR)/$(notdir $(1))' \
		$(foreach uri,$(call DOWNLOAD_URIS,$(1),$(PKG)),-u $(uri)) \
		$(QUIET) \
		--
endef

.PHONY: source configured-source archive
source:
	$(MAKE) -f $(firstword $(MAKEFILE_LIST)) archive
configured-source: MAKEOVERRIDES =
configured-source:
	$(MAKE) -f $(firstword $(MAKEFILE_LIST)) BUILD_DIR=$(BUILD_DIR) \
		HASH_FILE=$(HASH_FILE) SOURCE_NAME=$(SOURCE_NAME) SOURCE_SITE=$(SOURCE_SITE) archive
archive:
	$(call DOWNLOAD,$(SOURCE_NAME))
