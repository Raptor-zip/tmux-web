# デスクトップ映像ヘルパー（H.264 エンコード）。
# 必要: build-essential pkg-config libavcodec-dev libavutil-dev libswscale-dev
#       libva-dev libx11-dev libxext-dev libxdamage-dev libxfixes-dev
PKGS := libavcodec libavutil libswscale libva x11 xext xdamage xfixes
PKG_CONFIG ?= pkg-config
CFLAGS ?= -O3 -g
WARN := -std=gnu11 -D_GNU_SOURCE -Wall -Wextra -Wshadow -Wstrict-prototypes
BUILD ?= build
SRC := main.c encoder.c flow.c rate.c shrink.c
HDR := encoder.h flow.h rate.h shrink.h

$(BUILD)/desktop-video: $(SRC) $(HDR) Makefile
	@$(PKG_CONFIG) --exists --print-errors $(PKGS)
	@mkdir -p $(BUILD)
	$(CC) $(CPPFLAGS) $(CFLAGS) -fopenmp $(WARN) $$($(PKG_CONFIG) --cflags $(PKGS)) $(SRC) -o $@.tmp $(LDFLAGS) $$($(PKG_CONFIG) --libs $(PKGS)) -lm
	@mv -f $@.tmp $@

# ASan / UBSan 版。
asan:
	$(MAKE) BUILD=$(BUILD)/asan CFLAGS="-O1 -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -fno-omit-frame-pointer"

clean:
	rm -rf $(BUILD)

.PHONY: asan clean
